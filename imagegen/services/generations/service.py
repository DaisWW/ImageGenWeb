from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterable
from datetime import timedelta, timezone
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import selectinload

from ...config.channels import (
    AUTO_CHANNEL_ID,
    AUTO_CHANNEL_LABEL,
    MIXED_CHANNEL_ID,
    MIXED_CHANNEL_LABEL,
    Channel,
    ChannelRegistry,
)
from ...errors import ServiceError
from ...extensions import db
from ...models import (
    IMAGE_TEST_KIND,
    GenerationAttempt,
    GenerationItem,
    GenerationJob,
    GenerationReference,
    ImageTestRun,
    User,
    Workspace,
    new_public_id,
    utcnow,
)
from ...storage import ImageStorage
from ..billing import BillingService
from ..common import is_gpt_image_2_5_model, is_gpt_image_2_model, money
from ..settings import SystemSettingsService
from ..workspace_settings import sanitize_workspace_settings
from .contracts import SubmitGeneration, sanitize_workflow
from .estimates import GenerationDurationEstimator
from .masks import GenerationMaskManager
from .validation import GenerationRequestValidator

ACTIVE_GENERATION_STATUSES = ("queued", "running", "canceling", "reconnecting")


class GenerationService:
    def __init__(
        self,
        channels: ChannelRegistry,
        billing: BillingService,
        settings: SystemSettingsService,
        storage: ImageStorage,
    ):
        self.channels = channels
        self.billing = billing
        self.settings = settings
        self.storage = storage
        self.validator = GenerationRequestValidator(settings)
        self.masks = GenerationMaskManager(storage)
        self.duration_estimator = GenerationDurationEstimator()

    @staticmethod
    def studio_digest(operation_id: str, data: dict, mask_content: bytes | None) -> str:
        if not operation_id:
            return ""
        if not re.fullmatch("[0-9a-f]{32}", operation_id):
            raise ServiceError("生成操作 ID 无效", status_code=400)
        payload = {key: value for key, value in data.items() if key != "operation_id"}
        mask_digest = hashlib.sha256(mask_content).hexdigest() if mask_content is not None else None
        encoded = json.dumps([payload, mask_digest], sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(encoded.encode()).hexdigest()

    def studio_replay(self, user_id: int, operation_id: str, digest: str) -> GenerationJob | None:
        if not operation_id:
            return None
        row = db.session.execute(
            select(GenerationJob.id, GenerationJob.studio_request_digest).where(
                GenerationJob.user_id == user_id, GenerationJob.studio_operation_id == operation_id
            )
        ).one_or_none()
        if row is None:
            return None
        if row.studio_request_digest != digest:
            raise ServiceError("生成操作 ID 已用于不同的参数", status_code=409)
        return self.get_job(row.id, user_id=user_id)

    def submit(
        self,
        user_id: int,
        workspace: Workspace,
        request: SubmitGeneration,
        *,
        api_request_id: str | None = None,
        api_request_digest: str | None = None,
        studio_operation_id: str = "",
        studio_request_digest: str = "",
    ) -> GenerationJob:
        references = self.validator.load_references(workspace, request.reference_ids)
        generation_mask = self.masks.validate(request.mask, references)
        routing_channels, selected_model, normalized_size = self._resolve_routing(
            request,
            workspace.generation_kind,
            references,
        )
        if request.moderation == "low" and not is_gpt_image_2_model(selected_model.identifier):
            raise ServiceError("低强度内容审核仅支持 GPT Image 2 系列")
        if request.quality in {"xhigh", "max"} and not is_gpt_image_2_5_model(
            selected_model.identifier
        ):
            raise ServiceError("xhigh 和 max 质量仅支持 GPT Image 2.5 系列")
        requested_count = request.batch_count
        user = self.billing.lock_user(user_id)
        if not user.is_active:
            raise ServiceError("账户已被禁用", status_code=403)
        # The user lock serializes reservations across concurrent requests.
        replay = self.studio_replay(user_id, studio_operation_id, studio_request_digest)
        if replay is not None:
            return replay
        locked_workspace_id = db.session.scalar(
            select(Workspace.id)
            .where(Workspace.id == workspace.id, Workspace.user_id == user_id)
            .with_for_update()
        )
        if locked_workspace_id is None:
            raise ServiceError("工作站不存在", status_code=404)
        # Reserve the most expensive eligible provider up front.  A routed
        # item later records its concrete provider price and settlement charges
        # that amount while releasing the full per-item reservation.
        job = self._build_queued_job(
            workspace,
            request,
            routing_channels,
            selected_model.identifier,
            normalized_size,
            self.channels.version,
        )
        job.api_request_id = api_request_id
        job.api_request_digest = api_request_digest
        job.studio_operation_id = studio_operation_id or None
        job.studio_request_digest = studio_request_digest or None
        job.reserved_rmb = money(job.price_per_image_rmb * requested_count)
        stored_mask_path = ""
        try:
            self.billing.reserve(user, job.reserved_rmb)
            if generation_mask is not None and request.mask is not None:
                stored_mask = self.masks.save(
                    generation_mask,
                    user_id=user.id,
                    workspace_id=workspace.id,
                    job_id=job.id,
                )
                stored_mask_path = stored_mask.relative_path
                job.mask_target_asset_id = request.mask.target_asset_id
                job.mask_storage_path = stored_mask.relative_path
                job.mask_sha256 = stored_mask.sha256
                job.mask_byte_count = stored_mask.byte_count
                job.mask_width = stored_mask.width
                job.mask_height = stored_mask.height
            db.session.add(job)
            for position, asset in enumerate(references):
                db.session.add(
                    GenerationReference(
                        job_id=job.id,
                        asset_id=asset.id,
                        position=position,
                    )
                )
            if api_request_id is None:
                workspace.settings = sanitize_workspace_settings(
                    {
                        **(workspace.settings or {}),
                        "mode": request.mode,
                        "prompt": request.prompt,
                        "channel_id": job.items[0].channel_id,
                        "model": selected_model.identifier,
                        "size": normalized_size,
                        "quality": request.quality,
                        "output_format": request.output_format,
                        "compression": request.compression,
                        "transparent_background": request.transparent_background,
                        "moderation": request.moderation,
                        "batch_count": request.batch_count,
                        "generation_stage": job.workflow["generation_stage"],
                        "prompt_draft_id": job.workflow["prompt_draft_id"],
                        "creative_direction_id": job.workflow["creative_direction_id"],
                        "generation_strategy": job.workflow.get("generation_strategy", "sample"),
                    },
                    self.settings.runtime(),
                )
            db.session.commit()
        except Exception:
            db.session.rollback()
            if stored_mask_path:
                self.storage.delete(stored_mask_path)
            raise
        if api_request_id is not None:
            return job
        return self.get_job(job.id, user_id=user.id)

    def stage_image_test_jobs(
        self,
        workspace: Workspace,
        run_id: str,
        cases: Iterable[tuple[int, Channel, SubmitGeneration]],
    ) -> Decimal:
        """Queue validated cases in the administrator's existing transaction."""
        jobs = []
        channel_version = self.channels.version
        for index, channel, request in cases:
            try:
                model = channel.get_model(request.model)
            except ValueError as exc:
                raise ServiceError(f"{channel.label} 不支持模型") from exc
            size = self.validator.validate_request(channel, request, "image")
            job = self._build_queued_job(
                workspace, request, [channel], model.identifier, size, channel_version
            )
            job.image_test_run_id = run_id
            job.image_test_question_index = index
            jobs.append(job)
        db.session.add_all(jobs)
        return sum((job.price_per_image_rmb for job in jobs), start=Decimal("0"))

    @staticmethod
    def _build_queued_job(
        workspace: Workspace,
        request: SubmitGeneration,
        routing_channels: list[Channel],
        model: str,
        size: str,
        channel_version: str,
    ) -> GenerationJob:
        primary = routing_channels[0]
        selected = str(request.channel_id or "").strip() not in {"", AUTO_CHANNEL_ID}
        workflow = {} if workspace.kind == IMAGE_TEST_KIND else sanitize_workflow(request.workflow)
        workflow["moderation"] = request.moderation
        workflow["channel_routing"] = {
            "mode": "selected" if selected else "ordered",
            "candidate_ids": [channel.identifier for channel in routing_channels],
            "candidate_labels": [channel.label for channel in routing_channels],
        }
        prompts = request.item_prompts or (request.prompt,) * request.batch_count
        return GenerationJob(
            id=new_public_id(),
            user_id=workspace.user_id,
            workspace_id=workspace.id,
            channel_id=primary.identifier,
            channel_label=primary.label,
            channel_config_version=channel_version,
            kind=workspace.generation_kind,
            mode=request.mode,
            prompt=request.prompt.strip(),
            model=model,
            size=size,
            quality=request.quality,
            workflow=workflow,
            output_format=request.output_format,
            compression=request.compression,
            transparent_background=request.transparent_background,
            requested_count=request.batch_count,
            price_per_image_rmb=money(max(channel.price_rmb for channel in routing_channels)),
            reserved_rmb=money(0),
            charged_rmb=money(0),
            status="queued",
            items=[
                GenerationItem(
                    user_id=workspace.user_id,
                    channel_id=primary.identifier if selected else AUTO_CHANNEL_ID,
                    channel_label=primary.label if selected else AUTO_CHANNEL_LABEL,
                    position=position,
                    prompt=str(prompt).strip(),
                    status="queued",
                    charged_rmb=money(0),
                    provider_price_rmb=money(0),
                )
                for position, prompt in enumerate(prompts)
            ],
        )

    def _resolve_routing(
        self,
        request: SubmitGeneration,
        workspace_kind: str,
        references: list,
    ) -> tuple[list[Channel], object, str]:
        """Return the configured channels that can execute this request.

        Channel selection is deliberately deferred to the Worker so queued
        items can use a later provider when the earlier provider is
        full.  Submission still validates every eligible provider and chooses
        one model shared by the largest number of providers.
        """

        requested_channel_id = str(request.channel_id or "").strip()
        if requested_channel_id and requested_channel_id != AUTO_CHANNEL_ID:
            try:
                configured = [self.channels.get(requested_channel_id)]
            except ValueError as exc:
                raise ServiceError("生图渠道不存在或未启用") from exc
        else:
            configured = [
                channel
                for channel in self.channels.list(include_disabled=False)
                if channel.configured
            ]
        if not configured:
            raise ServiceError(
                "暂无可用生图渠道",
                code="channel_unavailable",
                status_code=503,
            )

        requested_model = str(request.model or "").strip()
        model_ids: list[str] = []
        if requested_model:
            model_ids = [requested_model]
        else:
            # Prefer a model shared by the largest number of channels. Ties
            # retain the configured channel order so the first provider stays
            # deterministic.
            for channel in configured:
                for model in channel.models:
                    if model.enabled and model.identifier not in model_ids:
                        model_ids.append(model.identifier)

        first_error: ServiceError | None = None
        best: tuple[list[Channel], object, str] | None = None
        for model_id in model_ids:
            candidates: list[Channel] = []
            normalized_size = ""
            model = None
            for channel in configured:
                try:
                    selected = channel.get_model(model_id)
                    normalized = self.validator.validate_request(
                        channel,
                        request,
                        workspace_kind,
                    )
                    self.validator.validate_references(channel, request.mode, references)
                except ValueError:
                    if first_error is None:
                        first_error = ServiceError(f"{channel.label} 不支持模型")
                    continue
                except ServiceError as exc:
                    if first_error is None:
                        first_error = exc
                    continue
                if model is None:
                    model = selected
                    normalized_size = normalized
                candidates.append(channel)
            if not candidates or model is None:
                continue
            trial = (candidates, model, normalized_size)
            if best is None or len(candidates) > len(best[0]):
                best = trial

        if best is not None:
            return best
        if first_error is not None:
            raise first_error
        raise ServiceError(
            "没有渠道支持当前生成请求",
            code="channel_unavailable",
            status_code=422,
        )

    def cancel(
        self,
        job_id: str,
        *,
        user_id: int | None = None,
        admin: bool = False,
    ) -> GenerationJob:
        user, job = self._lock_job_and_owner(job_id, user_id=user_id, admin=admin)
        if job.status in {"succeeded", "failed", "canceled", "partial"}:
            return job
        self._cancel_locked_job(user, job)
        db.session.commit()
        return job

    def stage_image_test_cancellation(self, run: ImageTestRun) -> bool:
        if run.user_id is None:
            return False
        user = self.billing.lock_user(run.user_id)
        jobs = list(
            db.session.scalars(
                select(GenerationJob)
                .options(selectinload(GenerationJob.items))
                .where(
                    GenerationJob.image_test_run_id == run.id,
                    GenerationJob.status.in_(ACTIVE_GENERATION_STATUSES),
                )
                .execution_options(populate_existing=True)
                .with_for_update()
            )
        )
        for job in jobs:
            self._cancel_locked_job(user, job)
        return bool(jobs)

    def _cancel_locked_job(self, user: User, job: GenerationJob) -> None:
        now = utcnow()
        job.cancel_requested_at = now
        releasable = Decimal("0")
        for item in job.items:
            if item.status not in ACTIVE_GENERATION_STATUSES:
                continue
            item.status = "canceled"
            item.cancel_requested_at = now
            item.retry_at = None
            item.completed_at = now
            item.claimed_by = None
            item.heartbeat_at = None
            retrying_attempt = db.session.scalar(
                select(GenerationAttempt)
                .where(
                    GenerationAttempt.item_id == item.id,
                    GenerationAttempt.status == "retrying",
                )
                .with_for_update()
            )
            if retrying_attempt is not None:
                retrying_attempt.status = "canceled"
                retrying_attempt.completed_at = now
                retrying_attempt.error_code = "canceled"
                retrying_attempt.error_message = "任务已取消"
            releasable += money(job.price_per_image_rmb)
        self.billing.release(user, job, releasable)
        self.refresh_job_status(job)

    def retry(
        self,
        job_id: str,
        *,
        user_id: int | None = None,
        admin: bool = False,
    ) -> GenerationJob:
        user, job = self._lock_job_and_owner(job_id, user_id=user_id, admin=admin)
        if not user.is_active:
            raise ServiceError("账户已被禁用", status_code=403)
        retryable_items = [item for item in job.items if item.status in {"failed", "interrupted"}]
        active_items = [
            item
            for item in job.items
            if item.status in {"queued", "running", "canceling", "reconnecting"}
        ]
        if active_items:
            retry_pending = bool((job.workflow or {}).get("_retry_pending"))
            if retry_pending and not retryable_items:
                return job
            raise ServiceError(
                "任务仍有图片正在生成，暂时无法重试",
                code="generation_retry_conflict",
                status_code=409,
            )
        if job.status not in {"failed", "partial"} or not retryable_items:
            raise ServiceError(
                "当前任务没有可重试的失败图片",
                code="generation_not_retryable",
                status_code=409,
            )
        reservation = money(job.price_per_image_rmb * len(retryable_items))
        self.billing.reserve(user, reservation)
        job.reserved_rmb = money(job.reserved_rmb + reservation)
        job.cancel_requested_at = None
        job.completed_at = None
        job.workflow = {**(job.workflow or {}), "_retry_pending": True}
        routing = job.workflow.get("channel_routing") if job.workflow else None
        ordered_routing = isinstance(routing, dict) and routing.get("mode") in {
            "ordered",
            "priority",
        }
        for item in retryable_items:
            item.status = "queued"
            if ordered_routing:
                item.channel_id = AUTO_CHANNEL_ID
                item.channel_label = AUTO_CHANNEL_LABEL
            item.provider_price_rmb = money(0)
            item.attempted_channel_ids = []
            item.circuit_probe = False
            item.retry_count = 0
            item.retry_at = None
            item.cancel_requested_at = None
            item.claimed_by = None
            item.heartbeat_at = None
            item.started_at = None
            item.completed_at = None
            item.estimated_seconds = None
            item.error_code = None
            item.error_message = None
            item.upstream_status = None
            item.upstream_request_id = None
            item.elapsed_seconds = None
        self.refresh_job_status(job)
        db.session.commit()
        return job

    def get_job(
        self,
        job_id: str,
        *,
        user_id: int | None = None,
        admin: bool = False,
    ) -> GenerationJob:
        query = (
            select(GenerationJob)
            .options(
                selectinload(GenerationJob.items).selectinload(GenerationItem.attempts),
                selectinload(GenerationJob.references).selectinload(GenerationReference.asset),
                selectinload(GenerationJob.user),
            )
            .where(GenerationJob.id == job_id, GenerationJob.kind != IMAGE_TEST_KIND)
        )
        if not admin:
            query = query.where(
                GenerationJob.user_id == user_id,
                GenerationJob.in_interactive_workspace(),
            )
        job = db.session.scalar(query)
        if job is None:
            raise ServiceError("生成任务不存在", status_code=404)
        return job

    def list_jobs(
        self,
        *,
        user_id: int | None = None,
        workspace_id: str | None = None,
        admin: bool = False,
        limit: int = 100,
    ) -> list[GenerationJob]:
        eager_options = [
            selectinload(GenerationJob.items).selectinload(GenerationItem.attempts),
            selectinload(GenerationJob.references).selectinload(GenerationReference.asset),
        ]
        if admin:
            eager_options.append(selectinload(GenerationJob.user))
        query = (
            select(GenerationJob)
            .options(*eager_options)
            .where(GenerationJob.kind != IMAGE_TEST_KIND)
        )
        if not admin or user_id is not None:
            query = query.where(GenerationJob.user_id == user_id)
        if not admin:
            query = query.where(GenerationJob.in_interactive_workspace())
        if workspace_id:
            query = query.where(GenerationJob.workspace_id == workspace_id)
        cutoff = utcnow() - timedelta(days=self.channels.queue.history_retention_days)
        query = query.where(
            (GenerationJob.completed_at.is_(None)) | (GenerationJob.completed_at >= cutoff)
        )
        query = query.order_by(GenerationJob.created_at.desc()).limit(min(max(limit, 1), 200))
        return list(db.session.scalars(query))

    def list_active_jobs(self, user_id: int) -> list[GenerationJob]:
        return list(
            db.session.scalars(
                select(GenerationJob)
                .options(selectinload(GenerationJob.items))
                .where(
                    GenerationJob.user_id == user_id,
                    GenerationJob.kind != IMAGE_TEST_KIND,
                    GenerationJob.in_interactive_workspace(),
                    GenerationJob.status.in_(("queued", "running", "canceling", "reconnecting")),
                )
                .order_by(GenerationJob.created_at)
            )
        )

    def queue_item_counts(
        self,
        *,
        user_id: int | None = None,
        workspace_id: str | None = None,
    ) -> tuple[int, int]:
        query = (
            select(GenerationItem.status, func.count(GenerationItem.id))
            .join(GenerationJob)
            .where(GenerationItem.status.in_(("running", "canceling", "reconnecting", "queued")))
        )
        if user_id is not None:
            query = query.where(GenerationJob.user_id == user_id)
        if workspace_id:
            query = query.where(GenerationJob.workspace_id == workspace_id)
        counts = dict(db.session.execute(query.group_by(GenerationItem.status)).all())
        return (
            int(counts.get("running", 0))
            + int(counts.get("canceling", 0))
            + int(counts.get("reconnecting", 0)),
            int(counts.get("queued", 0)),
        )

    def queue_positions(self) -> dict[str, int]:
        queued_ids = list(
            db.session.scalars(
                select(GenerationJob.id)
                .where(GenerationJob.status == "queued")
                .order_by(GenerationJob.created_at, GenerationJob.id)
            )
        )
        return {job_id: index + 1 for index, job_id in enumerate(queued_ids)}

    def estimate_seconds(self, job: GenerationJob, channel: Channel) -> Decimal:
        return self.duration_estimator.estimate_seconds(job, channel)

    def _lock_job_and_owner(
        self,
        job_id: str,
        *,
        user_id: int | None,
        admin: bool = False,
    ) -> tuple[User, GenerationJob]:
        visible_job = [GenerationJob.id == job_id, GenerationJob.kind != IMAGE_TEST_KIND]
        if not admin:
            visible_job.extend(
                (GenerationJob.user_id == user_id, GenerationJob.in_interactive_workspace())
            )
        owner_id = db.session.scalar(select(GenerationJob.user_id).where(*visible_job))
        if owner_id is None:
            raise ServiceError("生成任务不存在", status_code=404)

        user = self.billing.lock_user(owner_id)
        job_query = (
            select(GenerationJob).options(selectinload(GenerationJob.items)).where(*visible_job)
        )
        job = db.session.scalar(
            job_query.execution_options(populate_existing=True).with_for_update()
        )
        if job is None:
            raise ServiceError("生成任务不存在", status_code=404)
        return user, job

    @staticmethod
    def refresh_job_status(job: GenerationJob) -> None:
        statuses = [item.status for item in job.items]
        if any(status == "reconnecting" for status in statuses):
            job.status = "canceling" if job.cancel_requested_at else "reconnecting"
            return
        if any(status in {"running", "canceling"} for status in statuses):
            job.status = "canceling" if job.cancel_requested_at else "running"
            return
        if any(status == "queued" for status in statuses):
            job.status = "queued"
            return
        succeeded = statuses.count("succeeded")
        failed = statuses.count("failed") + statuses.count("interrupted")
        canceled = statuses.count("canceled")
        if succeeded == len(statuses):
            job.status = "succeeded"
        elif canceled == len(statuses):
            job.status = "canceled"
        elif succeeded:
            job.status = "partial"
        else:
            job.status = "failed" if failed else "canceled"
        workflow = job.workflow or {}
        if "_retry_pending" in workflow:
            job.workflow = {
                key: value for key, value in workflow.items() if key != "_retry_pending"
            }
        completed_times = [item.completed_at for item in job.items if item.completed_at]
        job.completed_at = max(
            completed_times,
            key=lambda value: (
                value.replace(tzinfo=timezone.utc)
                if value.tzinfo is None
                else value.astimezone(timezone.utc)
            ),
            default=utcnow(),
        )

    @staticmethod
    def refresh_job_channel_summary(job: GenerationJob) -> None:
        """Keep the legacy job-level channel fields useful for routed jobs."""

        assigned = []
        seen: set[str] = set()
        for item in job.items:
            identifier = str(item.channel_id or "").strip()
            if not identifier or identifier == AUTO_CHANNEL_ID or identifier in seen:
                continue
            seen.add(identifier)
            assigned.append((identifier, str(item.channel_label or "").strip()))
        if not assigned:
            return
        if len(assigned) == 1:
            job.channel_id, job.channel_label = assigned[0]
            return
        job.channel_id = MIXED_CHANNEL_ID
        job.channel_label = MIXED_CHANNEL_LABEL
