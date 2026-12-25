from datetime import timedelta
from unittest.mock import patch
from uuid import uuid4

import yaml
from sqlalchemy import func, select, text
from sqlalchemy.exc import OperationalError

from imagegen.extensions import db
from imagegen.models import AuditLog, GenerationJob, ImageTestRun, User, WalletLedger, utcnow
from imagegen.storage import StorageError
from tests.support.platform import CHANNEL_CONFIG, FakeProviderFactory, PlatformTestCase

ROOT = "/api/admin/image-tests"


class TestAdminImageTests(PlatformTestCase):
    def _run_request(self, admin):
        suite = admin.get(ROOT).json["suites"][0]
        return {
            "request_id": uuid4().hex,
            "suite_id": suite["id"],
            "suite_revision": suite["revision"],
            "targets": [{"channel_id": "test", "model": "model-a"}],
        }

    def test_delete_waits_for_concurrent_retry_before_removing_files(self):
        if db.engine.dialect.name != "postgresql":
            self.skipTest("PostgreSQL row-lock regression")
        admin = self.admin_client()
        run = admin.post(f"{ROOT}/runs", json=self._run_request(admin)).json["run"]
        item = db.session.get(GenerationJob, run["results"][0]["id"]).items[0]
        worker = self.create_worker()
        worker.providers = FakeProviderFactory()
        self.assertTrue(worker._claim(item.id))
        worker._process_item(item.id)
        db.session.expire_all()
        image = worker.storage.read(item.output_path)
        actor = self.admin.id
        # A retry has locked the actor and is about to read the same batch.
        with db.engine.begin() as retry:
            retry.execute(select(User.id).where(User.id == actor).with_for_update())
            db.session.execute(text("SET LOCAL lock_timeout = '250ms'"))
            with self.assertRaises(OperationalError) as blocked:
                self.services.image_test_runs.delete_runs(actor, [run["id"]])
            self.assertEqual(blocked.exception.orig.sqlstate, "55P03")
        self.assertTrue(image.is_file())
        self.assertEqual(admin.get(f"{ROOT}/runs/{run['id']}").status_code, 200)

    def test_delete_history_protects_active_runs_and_keeps_costs(self):
        admin = self.admin_client()
        path = f"{ROOT}/runs"
        request = self._run_request(admin)
        first, second, third = [
            admin.post(path, json={**request, "request_id": key}).json["run"]
            for key in (request["request_id"], uuid4().hex, uuid4().hex)
        ]
        first_path = f"{path}/{first['id']}"
        job_id = first["results"][0]["id"]
        item = db.session.get(GenerationJob, job_id).items[0]
        worker = self.create_worker()
        worker.providers = FakeProviderFactory()
        self.assertTrue(worker._claim(item.id))
        worker._process_item(item.id)
        db.session.expire_all()
        result = admin.get(first_path).json["run"]["results"][0]
        image = worker.storage.read(item.output_path)
        thumbnail = worker.storage.read(item.thumbnail_path)
        price = item.provider_price_rmb
        self.assertGreater(price, 0)
        selection = {"run_ids": [first["id"], second["id"]]}
        with self.app.app_context():
            self.assertEqual(self.user_client().delete(path, json=selection).status_code, 403)
        for invalid in ([], None, [first["id"], 2], ["bad"], [uuid4().hex for _ in range(21)]):
            with self.subTest(invalid=invalid):
                self.assertEqual(admin.delete(path, json={"run_ids": invalid}).status_code, 400)
        self.assertEqual(admin.delete(path, json=selection).status_code, 409)
        running = db.session.get(GenerationJob, second["results"][0]["id"]).items[0]
        self.assertTrue(worker._claim(running.id))
        self.assertEqual(admin.delete(path, json=selection).status_code, 409)
        self.assertTrue(image.is_file())
        self.assertTrue(thumbnail.is_file())
        admin.post(f"{path}/{second['id']}/cancel")
        with patch.object(worker.storage, "delete_job_directory", side_effect=StorageError("busy")):
            self.assertEqual(admin.delete(path, json=selection).status_code, 503)
        self.assertTrue(image.is_file())
        self.assertEqual(admin.get(first_path).json["run"]["results"][0], result)

        def partial_cleanup(*_args):
            image.unlink()
            raise StorageError("busy")

        with patch.object(worker.storage, "delete_job_directory", side_effect=partial_cleanup):
            self.assertEqual(admin.delete(path, json=selection).status_code, 503)
        self.assertEqual(admin.get(path).json["total"], 3)
        self.assertTrue(thumbnail.is_file())
        self.assertIsNone(admin.get(first_path).json["run"]["results"][0]["image_url"])
        self.assertIsNotNone(item.thumbnail_path)
        self.assertEqual(admin.delete(path, json=selection).status_code, 200)
        db.session.expire_all()
        self.assertFalse(image.exists())
        self.assertFalse(thumbnail.exists())
        history = admin.get(path).json
        self.assertEqual(history["total"], 1)
        self.assertEqual(history["runs"][0]["id"], third["id"])
        self.assertEqual(admin.delete(path, json=selection).status_code, 404)
        for url in (first_path, result["image_url"], result["thumbnail_url"]):
            self.assertEqual(admin.get(url).status_code, 404)
        verdict = admin.put(f"{first_path}/results/{job_id}", json={"verdict": "pass"})
        self.assertEqual(verdict.status_code, 404)
        self.assertEqual(admin.post(path, json=request).status_code, 409)
        self.assertEqual(
            admin.post(f"{first_path}/retry", json={"request_id": uuid4().hex}).status_code, 404
        )
        self.assertEqual(item.provider_price_rmb, price)
        self.assertIsNone(item.output_path)
        self.assertIsNone(item.thumbnail_path)
        self.assertFalse(item.prompt)
        self.assertFalse(item.job.prompt)
        run = db.session.get(ImageTestRun, first["id"])
        self.assertEqual(format(run.estimated_rmb, ".4f"), first["estimated_rmb"])
        self.assertFalse(run.questions)
        audits = dict(
            db.session.execute(
                select(AuditLog.target_id, AuditLog.details).where(
                    AuditLog.action == "image_test.run.delete"
                )
            ).all()
        )
        self.assertEqual(set(audits), set(selection["run_ids"]))
        self.assertEqual(
            audits[first["id"]], {"total_images": 1, "estimated_rmb": first["estimated_rmb"]}
        )

    def test_batch_preserves_questions_routes_each_image_and_keeps_wallet_clear(self):
        config = yaml.safe_load(CHANNEL_CONFIG)
        config["channels"].append({**config["channels"][0], "id": "other", "label": "另一个渠道"})
        self.channel_path.write_text(yaml.safe_dump(config, allow_unicode=True), encoding="utf-8")
        self.app.extensions["channel_registry"].reload(force=True)
        admin = self.admin_client()
        with self.app.app_context():
            regular = self.user_client()
            self.assertEqual(regular.get(ROOT).status_code, 403)
        catalog = admin.get(ROOT)
        self.assertNotIn("test-key-not-secret", catalog.get_data(as_text=True))

        question = {
            "title": "文字准确性",
            "prompt": "一张只写「春天」的中文海报",
            "criteria": "文字逐字正确",
            "size": "1024×1536",
            "quality": "high",
        }
        suite_response = admin.post(
            f"{ROOT}/suites", json={"name": "中文海报", "questions": [question]}
        )
        self.assertEqual(suite_response.status_code, 201)
        suite = suite_response.json["suite"]
        request = {
            "request_id": uuid4().hex,
            "suite_id": suite["id"],
            "suite_revision": suite["revision"],
            "targets": [
                {"channel_id": "test", "model": "model-a"},
                {"channel_id": "other", "model": "model-b"},
            ],
        }
        started = admin.post(f"{ROOT}/runs", json=request)
        self.assertEqual(started.status_code, 202, started.json)
        run = started.json["run"]
        self.assertEqual(run["counts"], {"queued": 2})
        self.assertEqual(run["estimated_rmb"], "2.5000")
        self.assertEqual(run["questions"][0]["size"], "1024x1536")
        progress = admin.get(f"{ROOT}/runs/{run['id']}?progress=1").json["run"]
        self.assertNotIn("questions", progress)
        self.assertEqual(progress["results"], run["results"])
        self.assertEqual(admin.post(f"{ROOT}/runs", json=request).json["run"]["id"], run["id"])
        changed = {**request, "targets": request["targets"][:1]}
        self.assertEqual(admin.post(f"{ROOT}/runs", json=changed).status_code, 409)
        with self.app.app_context():
            self.assertEqual(regular.get(f"{ROOT}/runs/{run['id']}").status_code, 403)

        updates = {
            "name": "更新后的题组",
            "revision": suite["revision"],
            "questions": [{**question, "prompt": "改成只写「夏天」"}],
        }
        suite_path = f"{ROOT}/suites/{suite['id']}"
        updated = admin.put(suite_path, json=updates)
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(admin.put(suite_path, json=updates).status_code, 409)
        deleted = admin.delete(suite_path, json={"revision": updated.json["suite"]["revision"]})
        self.assertEqual(deleted.status_code, 200)
        self.assertNotIn(suite["id"], [entry["id"] for entry in admin.get(ROOT).json["suites"]])

        worker = self.create_worker()
        worker.providers = FakeProviderFactory()
        for result in run["results"]:
            job = db.session.get(GenerationJob, result["id"])
            item_id = job.items[0].id
            self.assertTrue(worker._claim(item_id))
            worker.providers.adapter.fail = result["channel_id"] == "other"
            worker._process_item(item_id)
            self.assertEqual(worker.providers.adapter.request.model, result["model"])
            self.assertEqual(worker.providers.adapter.request.prompt, question["prompt"])

        db.session.expire_all()
        detail_path = f"{ROOT}/runs/{run['id']}"
        finished = admin.get(detail_path).json["run"]
        self.assertEqual(finished["suite_name"], suite["name"])
        self.assertEqual(finished["questions"], run["questions"])
        self.assertEqual(finished["counts"], {"succeeded": 1, "failed": 1})
        succeeded = next(
            result for result in finished["results"] if result["status"] == "succeeded"
        )
        failed = next(result for result in finished["results"] if result["status"] == "failed")
        self.assertEqual(failed["channel_id"], "other")
        self.assertEqual(failed["error_code"], "test_failure")
        self.assertEqual(admin.get(succeeded["image_url"]).mimetype, "image/png")
        self.assertEqual(admin.get(succeeded["thumbnail_url"]).mimetype, "image/webp")
        with self.app.app_context():
            self.assertEqual(regular.get(succeeded["image_url"]).status_code, 403)
        job = db.session.get(GenerationJob, succeeded["id"])
        self.assertEqual(admin.get(f"/media/outputs/{job.items[0].id}").status_code, 404)
        self.assertEqual(
            admin.post(
                "/api/library-images", json={"generation_item_id": job.items[0].id}
            ).status_code,
            404,
        )
        self.assertEqual(admin.get(f"/api/generations/{job.id}").status_code, 404)
        self.assertEqual(admin.get("/api/admin/generations").json["jobs"], [])
        self.assertEqual(admin.get("/api/workspaces").json["workspaces"], [])
        workspaces = [
            admin.post("/api/workspaces", json={"name": name}).json["workspace"]["id"]
            for name in ("绘图一", "绘图二")
        ]
        self.assertEqual(
            admin.put("/api/workspaces/order", json={"workspace_ids": workspaces}).status_code,
            200,
        )
        self.assertEqual(
            [workspace["id"] for workspace in admin.get("/api/workspaces").json["workspaces"]],
            workspaces,
        )
        self.assertEqual(
            db.session.scalar(
                select(func.count(WalletLedger.id)).where(
                    WalletLedger.entry_type == "generation_charge"
                )
            ),
            0,
        )
        self.assertEqual(self.admin.balance_rmb, 0)
        self.assertEqual(self.admin.reserved_rmb, 0)

        interrupted_job = db.session.get(GenerationJob, failed["id"])
        interrupted_job.status = "interrupted"
        interrupted_job.completed_at = utcnow()
        interrupted_job.items[0].status = "interrupted"
        db.session.commit()
        verdict_path = f"{detail_path}/results/{succeeded['id']}"
        self.assertEqual(admin.put(verdict_path, json={"verdict": "pass"}).status_code, 200)
        retry = admin.post(f"{detail_path}/retry", json={"request_id": uuid4().hex})
        self.assertEqual(retry.status_code, 202, retry.json)
        retried = retry.json["run"]
        self.assertEqual(retried["total"], 1)
        self.assertEqual(retried["retry_of"], run["id"])
        self.assertEqual(retried["questions"], run["questions"])
        self.assertEqual(retried["results"][0]["channel_id"], "other")
        self.assertEqual(retried["results"][0]["model"], "model-b")
        self.assertIn(
            "pass", {result["verdict"] for result in admin.get(detail_path).json["run"]["results"]}
        )
        canceled = admin.post(f"{ROOT}/runs/{retried['id']}/cancel").json["run"]
        self.assertEqual(canceled["counts"], {"canceled": 1})
        self.assertEqual(admin.get(f"{ROOT}/runs").json["total"], 2)

    def test_invalid_selection_rolls_back_and_retention_removes_empty_run(self):
        admin = self.admin_client()
        for prompt in ("包含空字符\x00", "不完整的字符\ud800"):
            with self.subTest(prompt=repr(prompt)):
                self.assertEqual(
                    admin.post(
                        f"{ROOT}/suites",
                        json={"name": "非法题组", "questions": [{"title": "A", "prompt": prompt}]},
                    ).status_code,
                    400,
                )
        default_suite = admin.get(ROOT).json["suites"][0]
        self.assertEqual(default_suite["name"], "二次元苗刀·建模三视图")
        self.assertTrue(default_suite["builtin"])
        self.assertEqual(
            admin.delete(
                f"{ROOT}/suites/{default_suite['id']}", json={"revision": default_suite["revision"]}
            ).status_code,
            400,
        )
        (question,) = default_suite["questions"]
        self.assertEqual(question["title"], "鹤羽苗刀·正侧俯三视图")
        request = {
            "request_id": uuid4().hex,
            "suite_id": default_suite["id"],
            "suite_revision": default_suite["revision"],
            "targets": [
                {"channel_id": "test", "model": "model-a"},
                {"channel_id": "test", "model": "disabled-model"},
            ],
        }
        self.assertEqual(admin.post(f"{ROOT}/runs", json=request).status_code, 400)
        self.assertEqual(db.session.scalar(select(func.count(GenerationJob.id))), 0)
        self.assertEqual(admin.get(f"{ROOT}/runs").json["total"], 0)

        request["targets"].pop()
        stale_request = {**request, "suite_revision": default_suite["revision"] - 1}
        self.assertEqual(admin.post(f"{ROOT}/runs", json=stale_request).status_code, 409)
        started = admin.post(f"{ROOT}/runs", json=request)
        self.assertEqual(started.status_code, 202, started.json)
        run = started.json["run"]
        self.assertEqual(run["questions"], [question])
        (result,) = run["results"]
        job = db.session.get(GenerationJob, result["id"])
        self.assertEqual(job.items[0].prompt, question["prompt"])
        path = f"{ROOT}/runs/{run['id']}"
        self.assertEqual(admin.post(f"{path}/cancel").status_code, 200)
        old = utcnow() - timedelta(days=31)
        db.session.get(ImageTestRun, run["id"]).created_at = old
        job.completed_at = old
        db.session.commit()
        self.assertEqual(
            self.create_worker().retention.cleanup(), {"jobs": 1, "assets": 0, "errors": 0}
        )
        self.assertEqual(admin.get(path).status_code, 404)
