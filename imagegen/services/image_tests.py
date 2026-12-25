from __future__ import annotations

import hashlib
import json
import re
from collections import defaultdict
from decimal import Decimal

from sqlalchemy import func, select, update
from sqlalchemy.orm import defer, joinedload, load_only

from ..config.channels import Channel
from ..errors import ServiceError
from ..extensions import db
from ..models import (
    IMAGE_TEST_KIND,
    AuditLog,
    GenerationItem,
    GenerationJob,
    ImageTestRun,
    ImageTestSuite,
    Workspace,
    new_public_id,
    utcnow,
)
from ..storage import StorageError
from .common import normalize_image_size
from .generations import ACTIVE_GENERATION_STATUSES, GenerationService, SubmitGeneration
from .settings import SystemSettingsService

MAX_TEST_IMAGES = 100
MAX_TEST_QUESTIONS = 20
HISTORY_PAGE_SIZE = 20
TEST_QUALITIES = ("auto", "low", "medium", "high")


def _bounded_text(value: object, limit: int, label: str, *, optional: bool = False) -> str:
    if not isinstance(value, str) or "\x00" in value:
        raise ServiceError(f"{label}必须是有效文本")
    text = value.strip()
    if len(text) > limit or (not text and not optional):
        raise ServiceError(f"{label}长度无效，最多 {limit} 个字符")
    try:
        text.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ServiceError(f"{label}必须是有效文本") from exc
    return text


def _record_audit(user_id: int, action: str, target_id: str, kind: str, **details) -> None:
    db.session.add(
        AuditLog(
            actor_user_id=user_id,
            action=f"image_test.{action}",
            target_type=f"image_test_{kind}",
            target_id=target_id,
            details=details,
        )
    )


DEFAULT_SUITE = ImageTestSuite(
    id="default",
    name="二次元苗刀·建模三视图",
    revision=2,
    questions=[
        {
            "title": "鹤羽苗刀·正侧俯三视图",
            "prompt": (
                "画一张供游戏三维建模参考的东方幻想二次元道具设定图，主体是同一柄原创鹤羽苗刀。"
                "刀身细长微弧，半透明青玉中浮现浅金云纹。象牙白护手呈展开的鹤翼，墨青长柄以朱红短绳结收尾。"
                "用纤细线稿、干净的动画式分色和克制的高光区分青玉、护手和缠柄材质。"
                "浅暖灰背景上仅放三个同倍率正交视图，从左到右依次为正视、右侧视、俯视。"
                "正视展示刀身宽面，右侧视展示绕长轴转过九十度的窄面。两图刀尖朝上，刀尖、护手、柄尾等高对齐。"
                "俯视从刀尖上方沿长轴看，呈现道具可见的轮廓。三个视图保留相同的造型、配色和饰件位置，"
                "轮廓完整入画，视图之间留足空白。"
            ),
            "criteria": "图中恰有正、侧、俯三个正交视图，正侧图等比、等高，俯视方向正确。"
            "核对各视图可见的鹤翼护手、玉质刀身和朱红绳结是否对应，检查外轮廓完整性与材质区分。",
            "size": "1536x1024",
            "quality": "auto",
        },
    ],
)


class ImageTestSuiteService:
    def __init__(self, settings: SystemSettingsService):
        self.settings = settings

    @staticmethod
    def list_suites() -> list[ImageTestSuite]:
        return [
            DEFAULT_SUITE,
            *db.session.scalars(select(ImageTestSuite).order_by(ImageTestSuite.created_at.desc())),
        ]

    @staticmethod
    def get(suite_id: str, *, lock: bool = False) -> ImageTestSuite:
        if suite_id == DEFAULT_SUITE.id:
            if lock:
                raise ServiceError("请先复制内置题组再编辑", status_code=400)
            return DEFAULT_SUITE
        query = select(ImageTestSuite).where(ImageTestSuite.id == suite_id)
        suite = db.session.scalar(query.with_for_update() if lock else query)
        if suite is None:
            raise ServiceError("题组不存在", status_code=404)
        return suite

    def save(self, user_id: int, data: dict, suite_id: str = "") -> ImageTestSuite:
        name = _bounded_text(data.get("name"), 80, "题组名称")
        questions = data.get("questions")
        if not isinstance(questions, list) or not 1 <= len(questions) <= MAX_TEST_QUESTIONS:
            raise ServiceError(f"每个题组需要 1 到 {MAX_TEST_QUESTIONS} 道题")
        parsed = [self._question(question, index) for index, question in enumerate(questions, 1)]
        if suite_id:
            suite = self.get(suite_id, lock=True)
            self.check_revision(suite, data.get("revision"))
            suite.revision += 1
        else:
            suite = ImageTestSuite(id=new_public_id())
            db.session.add(suite)
        suite.name = name
        suite.questions = parsed
        _record_audit(user_id, "suite.update" if suite_id else "suite.create", suite.id, "suite")
        db.session.commit()
        return suite

    def delete(self, user_id: int, suite_id: str, data: dict) -> None:
        suite = self.get(suite_id, lock=True)
        self.check_revision(suite, data.get("revision"))
        db.session.delete(suite)
        _record_audit(user_id, "suite.delete", suite_id, "suite")
        db.session.commit()

    def _question(self, value: object, number: int) -> dict:
        if not isinstance(value, dict):
            raise ServiceError(f"第 {number} 题无效")
        quality = value.get("quality", "auto")
        if quality not in TEST_QUALITIES:
            raise ServiceError(f"第 {number} 题的质量无效")
        return {
            "title": _bounded_text(value.get("title"), 80, f"第 {number} 题的名称"),
            "prompt": _bounded_text(
                value.get("prompt"),
                self.settings.runtime().max_prompt_characters,
                f"第 {number} 题的提示词",
            ),
            "criteria": _bounded_text(
                value.get("criteria", ""), 500, f"第 {number} 题的评审标准", optional=True
            ),
            "size": normalize_image_size(value.get("size") or "auto"),
            "quality": quality,
        }

    @staticmethod
    def check_revision(suite: ImageTestSuite, revision: object) -> None:
        if type(revision) is not int or revision != suite.revision:
            raise ServiceError("题组已更新，请刷新后再操作", status_code=409)


class ImageTestRunService:
    def __init__(self, generations: GenerationService, suites: ImageTestSuiteService):
        self.generations = generations
        self.suites = suites

    def _lock_admin(self, user_id: int) -> None:
        # The audit FK also locks the actor. Always take this lock before the run.
        user = self.generations.billing.lock_user(user_id)
        if not user.is_admin or not user.is_active:
            raise ServiceError("没有生图测评权限", status_code=403)

    def _run_cases(
        self, data: dict, retry_of: str | None
    ) -> tuple[str, list[dict], list[tuple[int, str, str]]]:
        if retry_of:
            original = self.get_run(retry_of, lock=True)
            jobs = self.jobs(retry_of)
            if any(job.status in ACTIVE_GENERATION_STATUSES for job in jobs):
                raise ServiceError("请等当前批次结束后重试", status_code=409)
            cells = [
                (job.image_test_question_index, job.channel_id, job.model)
                for job in jobs
                if job.status in {"failed", "interrupted"}
            ]
            if not cells:
                raise ServiceError("当前批次没有可重试的失败项", status_code=409)
            return original.suite_name, original.questions, cells

        suite = self.suites.get(_bounded_text(data.get("suite_id"), 32, "题组"))
        self.suites.check_revision(suite, data.get("suite_revision"))
        targets = self._targets(data.get("targets"))
        if len(suite.questions) * len(targets) > MAX_TEST_IMAGES:
            raise ServiceError(f"单批测评最多生成 {MAX_TEST_IMAGES} 张图")
        cells = [
            (index, channel_id, model)
            for index in range(len(suite.questions))
            for channel_id, model in targets
        ]
        return suite.name, suite.questions, cells

    def start(self, user_id: int, data: dict, *, retry_of: str | None = None) -> ImageTestRun:
        request_id = data.get("request_id")
        if not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id):
            raise ServiceError("测试请求 ID 无效")
        run_id = hashlib.sha256(f"{user_id}:{request_id}".encode()).hexdigest()[:32]
        digest = hashlib.sha256(
            json.dumps(
                [retry_of, data.get("suite_id"), data.get("suite_revision"), data.get("targets")],
                sort_keys=True,
            ).encode()
        ).hexdigest()
        try:
            self._lock_admin(user_id)
            existing = db.session.get(ImageTestRun, run_id)
            if existing:
                if existing.deleted_at is not None:
                    raise ServiceError("该请求对应的测评批次已删除", status_code=409)
                if existing.request_digest != digest:
                    raise ServiceError("测试请求 ID 已用于其他批次", status_code=409)
                return existing
            suite_name, questions, cells = self._run_cases(data, retry_of)
            run = ImageTestRun(
                id=run_id,
                user_id=user_id,
                suite_name=suite_name,
                questions=questions,
                total_images=len(cells),
                estimated_rmb=Decimal("0"),
                request_digest=digest,
                retry_of=retry_of,
            )
            workspace = self._workspace(user_id)
            db.session.add(run)
            db.session.flush()
            channels_by_id = {
                channel.identifier: channel
                for channel in self.generations.channels.list(include_disabled=False)
                if channel.configured
            }
            generation_requests = self._generation_requests(cells, questions, channels_by_id)
            run.estimated_rmb = self.generations.stage_image_test_jobs(
                workspace, run_id, generation_requests
            )
            _record_audit(user_id, "run.retry" if retry_of else "run.start", run_id, "run")
            db.session.commit()
        except Exception:
            db.session.rollback()
            raise
        return run

    @staticmethod
    def _workspace(user_id: int) -> Workspace:
        workspace = db.session.scalar(
            select(Workspace).where(Workspace.user_id == user_id, Workspace.kind == IMAGE_TEST_KIND)
        )
        if workspace is None:
            workspace_id = new_public_id()
            workspace = Workspace(
                id=workspace_id,
                user_id=user_id,
                name=f"生图测评 {workspace_id}",
                kind=IMAGE_TEST_KIND,
            )
            db.session.add(workspace)
        return workspace

    @staticmethod
    def _generation_requests(
        cells: list[tuple[int, str, str]],
        questions: list[dict],
        channels: dict[str, Channel],
    ) -> list[tuple[int, Channel, SubmitGeneration]]:
        requests = []
        for index, channel_id, model in cells:
            channel = channels.get(channel_id)
            if channel is None:
                raise ServiceError("生图渠道不存在或未启用")
            question = questions[index]
            formats = channel.capabilities.formats
            request = SubmitGeneration(
                channel_id=channel_id,
                model=model,
                mode="text2img",
                prompt=question["prompt"],
                size=question["size"],
                quality=question["quality"],
                output_format="png" if "png" in formats else formats[0],
                compression=90,
                batch_count=1,
                reference_ids=(),
            )
            requests.append((index, channel, request))
        return requests

    @staticmethod
    def get_run(run_id: str, *, include_questions: bool = True, lock: bool = False) -> ImageTestRun:
        options = () if include_questions else (defer(ImageTestRun.questions),)
        run = db.session.get(ImageTestRun, run_id, options=options, with_for_update=lock)
        if run is None or run.deleted_at is not None:
            raise ServiceError("测评批次不存在或已过期", status_code=404)
        return run

    @staticmethod
    def jobs(run_id: str) -> list[GenerationJob]:
        return list(
            db.session.scalars(
                select(GenerationJob)
                .options(
                    defer(GenerationJob.prompt),
                    defer(GenerationJob.workflow),
                    joinedload(GenerationJob.items).defer(GenerationItem.prompt),
                )
                .where(GenerationJob.image_test_run_id == run_id)
                .order_by(
                    GenerationJob.image_test_question_index,
                    GenerationJob.created_at,
                    GenerationJob.id,
                )
            ).unique()
        )

    @staticmethod
    def list_runs(limit: int, offset: int) -> tuple[list[tuple[ImageTestRun, dict[str, int]]], int]:
        visible = ImageTestRun.deleted_at.is_(None)
        runs = list(
            db.session.scalars(
                select(ImageTestRun)
                .where(visible)
                .options(
                    load_only(
                        ImageTestRun.suite_name,
                        ImageTestRun.total_images,
                        ImageTestRun.estimated_rmb,
                        ImageTestRun.retry_of,
                        ImageTestRun.created_at,
                    )
                )
                .order_by(ImageTestRun.created_at.desc(), ImageTestRun.id.desc())
                .limit(limit)
                .offset(offset)
            )
        )
        counts: dict[str, dict[str, int]] = defaultdict(dict)
        for run_id, status, count in db.session.execute(
            select(GenerationJob.image_test_run_id, GenerationJob.status, func.count())
            .where(GenerationJob.image_test_run_id.in_([run.id for run in runs]))
            .group_by(GenerationJob.image_test_run_id, GenerationJob.status)
        ):
            counts[run_id][status] = count
        total = db.session.scalar(select(func.count()).select_from(ImageTestRun).where(visible))
        return [(run, counts[run.id]) for run in runs], total

    def delete_runs(self, user_id: int, run_ids: object) -> None:
        if not isinstance(run_ids, list) or not 1 <= len(run_ids) <= HISTORY_PAGE_SIZE:
            raise ServiceError(f"请选择 1 到 {HISTORY_PAGE_SIZE} 个测评批次")
        if any(
            not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{32}", key) for key in run_ids
        ):
            raise ServiceError("测评批次 ID 无效")
        try:
            self._lock_admin(user_id)
            runs = db.session.scalars(
                select(ImageTestRun)
                .options(load_only(ImageTestRun.total_images, ImageTestRun.estimated_rmb))
                .where(ImageTestRun.id.in_(run_ids), ImageTestRun.deleted_at.is_(None))
                .order_by(ImageTestRun.id)
                .with_for_update()
            ).all()
            if len(runs) != len(set(run_ids)):
                raise ServiceError("部分测评批次已删除或已过期，请刷新后重试", status_code=404)
            # Lock jobs in the same order for overlapping selections. Each test job has one item.
            jobs = db.session.execute(
                select(
                    GenerationJob.id,
                    GenerationJob.user_id,
                    GenerationJob.workspace_id,
                    GenerationJob.status,
                    GenerationItem.status.label("item_status"),
                    (
                        GenerationItem.output_path.is_not(None)
                        | GenerationItem.thumbnail_path.is_not(None)
                    ).label("has_output"),
                )
                .outerjoin(GenerationItem)
                .where(
                    GenerationJob.image_test_run_id.in_(run_ids),
                    GenerationJob.kind == IMAGE_TEST_KIND,
                )
                .order_by(GenerationJob.id)
                .with_for_update(of=GenerationJob)
            ).all()
            if any(
                job.status in ACTIVE_GENERATION_STATUSES
                or job.item_status in ACTIVE_GENERATION_STATUSES
                for job in jobs
            ):
                raise ServiceError("所选批次仍有任务未结束，暂时无法删除", status_code=409)

            removed = []
            for job in jobs:
                if not job.has_output:
                    continue
                try:
                    self.generations.storage.delete_job_directory(
                        job.user_id, job.workspace_id, job.id
                    )
                except StorageError:
                    self._stage_cleanup_progress(removed, job.id)
                    raise
                removed.append(job.id)

            # Keep prices and request IDs until normal retention.
            job_ids = [job.id for job in jobs]
            db.session.execute(
                update(GenerationItem)
                .where(GenerationItem.job_id.in_(job_ids))
                .values(prompt="", output_path=None, thumbnail_path=None)
            )
            db.session.execute(
                update(GenerationJob)
                .where(GenerationJob.id.in_(job_ids))
                .values(prompt="", image_test_verdict=None)
            )
            now = utcnow()
            for run in runs:
                run.deleted_at = now
                run.questions = []
                run.suite_name = ""
                _record_audit(
                    user_id,
                    "run.delete",
                    run.id,
                    "run",
                    total_images=run.total_images,
                    estimated_rmb=format(run.estimated_rmb, ".4f"),
                )
            db.session.commit()
        except StorageError as exc:
            # Only completed file removals are staged. The batches remain available for retry.
            db.session.commit()
            raise ServiceError("部分测评图片清理失败，请重试删除", status_code=503) from exc
        except Exception:
            db.session.rollback()
            raise

    def _stage_cleanup_progress(self, removed: list[str], failed_job_id: str) -> None:
        # A directory deletion can fail after removing just the image or thumbnail.
        if removed:
            db.session.execute(
                update(GenerationItem)
                .where(GenerationItem.job_id.in_(removed))
                .values(output_path=None, thumbnail_path=None)
            )
        item = db.session.scalar(
            select(GenerationItem)
            .options(load_only(GenerationItem.output_path, GenerationItem.thumbnail_path))
            .where(GenerationItem.job_id == failed_job_id)
        )
        for field in ("output_path", "thumbnail_path"):
            path = getattr(item, field)
            if path:
                try:
                    self.generations.storage.read(path)
                except FileNotFoundError:
                    setattr(item, field, None)

    def cancel(self, user_id: int, run_id: str) -> ImageTestRun:
        run = self.get_run(run_id)
        try:
            if self.generations.stage_image_test_cancellation(run):
                _record_audit(user_id, "run.cancel", run_id, "run")
            db.session.commit()
        except Exception:
            db.session.rollback()
            raise
        return run

    @staticmethod
    def review(run_id: str, job_id: str, verdict: object) -> None:
        if verdict not in ("", "pass", "fail", "review"):
            raise ServiceError("复核标记无效")
        ImageTestRunService.get_run(run_id, include_questions=False, lock=True)
        job = db.session.scalar(
            select(GenerationJob)
            .where(GenerationJob.id == job_id, GenerationJob.image_test_run_id == run_id)
            .with_for_update()
        )
        if job is None:
            raise ServiceError("测评结果不存在", status_code=404)
        if job.status != "succeeded":
            raise ServiceError("图片生成完成后才能复核", status_code=409)
        job.image_test_verdict = verdict or None
        db.session.commit()

    def _targets(self, value: object) -> list[tuple[str, str]]:
        if not isinstance(value, list) or not 1 <= len(value) <= MAX_TEST_IMAGES:
            raise ServiceError("请选择要测试的渠道模型")
        targets = []
        for target in value:
            if not isinstance(target, dict):
                raise ServiceError("渠道模型选项无效")
            targets.append(
                (
                    _bounded_text(target.get("channel_id"), 64, "渠道 ID"),
                    _bounded_text(target.get("model"), 100, "模型 ID"),
                )
            )
        return list(dict.fromkeys(targets))
