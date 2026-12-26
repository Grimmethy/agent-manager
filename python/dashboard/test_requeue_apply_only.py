"""Regression test: requeueing a task blocked at the apply stage answers 200.

Before the fix, api_task_requeue's apply-only branch called now_iso() while a later
local assignment (now_iso = datetime.now(...)) made the name local to the whole
function, so the route raised UnboundLocalError and answered 500 for every task
blocked at apply. The fix stamps the time directly with
datetime.now(timezone.utc).isoformat().

This test drives POST /api/task/blocked/<id>/requeue through app.test_client() for a
record that is blocked at apply (rawDiff, blockedStage 'apply', localVerdict
'approved', two localVotes) and checks: status 200, the record moved to approved/,
the blocked file is gone, and the 'requeued_with_diff' history event carries a time.

Run from python/dashboard: python -m unittest test_requeue_apply_only -v
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class RequeueApplyOnlyTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._orig_env_path = app.ENV_FILE_PATH
        app.ENV_FILE_PATH = Path(self._tmp.name) / "agent-manager.env"
        self._saved = {k: os.environ.get(k) for k in
                       ("AGENT_MANAGER_REPO_ROOT", "AGENT_MANAGER_PIPELINE_DIR")}
        for k in self._saved:
            os.environ.pop(k, None)
        self.pipeline_dir = Path(self._tmp.name) / "pipeline"
        self.pipeline_dir.mkdir(parents=True, exist_ok=True)
        app.ENV_FILE_PATH.write_text(
            f"AGENT_MANAGER_PIPELINE_DIR={self.pipeline_dir}\n",
            encoding="utf-8",
        )
        self.client = app.app.test_client()
        for state in ("blocked", "approved", "pending", "done"):
            (self.pipeline_dir / "queue" / state).mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        app.ENV_FILE_PATH = self._orig_env_path
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self._tmp.cleanup()

    def _write_blocked_apply_record(self, task_id):
        data = {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "title": "Apply-stage fixture",
            "status": "blocked",
            "blockedStage": "apply",
            "blockedReason": "apply failed: patch did not apply",
            "localVerdict": "approved",
            "localVotes": ["approve", "approve"],
            "rawDiff": "diff --git a/x b/x\n",
            "history": [
                {"stage": "created", "at": "2026-12-01T00:00:00+00:00"},
                {"stage": "blocked", "at": "2026-12-02T00:00:00+00:00",
                 "detail": "apply failed"},
            ],
        }
        p = self.pipeline_dir / "queue" / "blocked" / f"{task_id}.json"
        p.write_text(json.dumps(data), encoding="utf-8")
        return p

    def test_requeue_apply_stage_blocked_task_returns_200_and_moves_to_approved(self):
        task_id = "adhoc-requeue-apply-only-test-1"
        blocked_path = self._write_blocked_apply_record(task_id)

        resp = self.client.post(
            f"/api/task/blocked/{task_id}/requeue",
            data=json.dumps({}),
            content_type="application/json",
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))

        approved_path = self.pipeline_dir / "queue" / "approved" / f"{task_id}.json"
        self.assertTrue(approved_path.exists(), "record must be moved to approved/")
        self.assertFalse(blocked_path.exists(), "record must leave blocked/")

        moved = json.loads(approved_path.read_text(encoding="utf-8"))
        self.assertEqual(moved.get("rawDiff"), "diff --git a/x b/x\n")
        self.assertNotIn("blockedStage", moved)

        requeued_event = None
        for ev in moved.get("history", []):
            if isinstance(ev, dict) and ev.get("stage") == "requeued_with_diff":
                requeued_event = ev
                break
        self.assertIsNotNone(requeued_event, "must have a 'requeued_with_diff' history event")
        self.assertTrue(requeued_event.get("at"), "history event must carry a time")


    def _requeue_with(self, task_id, verdict, votes):
        data = {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "title": "Apply-stage fixture",
            "status": "blocked",
            "blockedStage": "apply",
            "blockedReason": "apply failed: outside reason",
            "localVerdict": verdict,
            "localVotes": votes,
            "rawDiff": "diff --git a/x b/x\n",
            "history": [{"stage": "created", "at": "2026-12-01T00:00:00+00:00"}],
        }
        blocked_path = self.pipeline_dir / "queue" / "blocked" / f"{task_id}.json"
        blocked_path.write_text(json.dumps(data), encoding="utf-8")
        resp = self.client.post(
            f"/api/task/blocked/{task_id}/requeue",
            data=json.dumps({}),
            content_type="application/json",
        )
        return resp

    def test_real_confident_approve_text_with_two_approve_votes_goes_to_approved(self):
        task_id = "adhoc-requeue-real-approve-text-1"
        resp = self._requeue_with(
            task_id,
            "Confident majority APPROVE (votes: 2/3 real)\n\nlooks good",
            [{"verdict": "APPROVE"}, {"verdict": "APPROVE"}],
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        approved_path = self.pipeline_dir / "queue" / "approved" / f"{task_id}.json"
        self.assertTrue(approved_path.exists(), "record must be moved to approved/")
        moved = json.loads(approved_path.read_text(encoding="utf-8"))
        self.assertEqual(moved.get("rawDiff"), "diff --git a/x b/x\n")
        self.assertTrue(resp.get_json().get("diffCarried"))

    def test_reject_text_goes_to_fresh_draft_not_approved(self):
        task_id = "adhoc-requeue-reject-text-1"
        resp = self._requeue_with(
            task_id,
            "Confident majority REJECT (votes: 2/3 real)\n\nnope",
            [{"verdict": "REJECT"}, {"verdict": "REJECT"}],
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertFalse((self.pipeline_dir / "queue" / "approved" / f"{task_id}.json").exists())
        self.assertNotIn("diffCarried", resp.get_json())

    def test_single_approve_vote_goes_to_fresh_draft_not_approved(self):
        task_id = "adhoc-requeue-one-vote-1"
        resp = self._requeue_with(
            task_id,
            "Confident majority APPROVE (votes: 1/1 real)\n\nok",
            [{"verdict": "APPROVE"}, {"verdict": "REJECT"}],
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertFalse((self.pipeline_dir / "queue" / "approved" / f"{task_id}.json").exists())
        self.assertNotIn("diffCarried", resp.get_json())


if __name__ == "__main__":
    unittest.main()
