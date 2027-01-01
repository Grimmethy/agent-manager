"""Partial-work handling in the dashboard requeue route (api_task_requeue) for a blocked continuation.

Keep: the four continuation fields and a 'partial work kept (<n> characters)' history line are carried over.
Drop (dropPartial true): the dropped diff is archived first, the fields are removed, and a drop line is added.
Dismiss: at or over the limit, or with no limit supplied, the fields are removed and a reason line is added.
Non-continuation and needs-clarification records keep today's shape: no partial-work line.

Fixtures only: a temporary queue directory, never the real queue. No network, no model call.

Run: .venv/bin/python -m unittest python.dashboard.tests.test_task_requeue
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

DASH = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(DASH))

import app  # noqa: E402

PARTIAL_FIELDS = ("priorPartialDiff", "agenticContinuationNote", "agenticContinuationCount", "isAgenticContinuation")
DIFF = "diff --git a/x.js b/x.js\n+ partial line one\n+ partial line two\n"


class RequeueBase(unittest.TestCase):
    def setUp(self):
        self.pipe = Path(tempfile.mkdtemp())
        self.q = self.pipe / "queue"
        self.client = app.app.test_client()
        p = mock.patch.object(app, "queue_dir", return_value=self.q)
        p.start()
        self.addCleanup(p.stop)

    def put(self, state, task_id, **extra):
        d = self.q / state
        d.mkdir(parents=True, exist_ok=True)
        rec = {
            "id": task_id,
            "domain": "core",
            "source": "adhoc",
            "title": "partial work",
            "status": "blocked",
            "createdAt": "2026-12-20T00:00:00Z",
            "promptContext": {"rawText": "Build it.\nFiles: src/a.js"},
            "history": [{"stage": "created", "at": "x"}],
            **extra,
        }
        (d / f"{task_id}.json").write_text(json.dumps(rec))

    def continuation(self, **extra):
        base = dict(
            blockedStage="review",
            blockedReason="REJECT: the diff stopped halfway.",
            isAgenticContinuation=True,
            agenticContinuationCount=1,
            agenticContinuationNote="continue from line 40",
            priorPartialDiff=DIFF,
        )
        base.update(extra)
        return base

    def requeue(self, state, task_id, body=None):
        return self.client.post(f"/api/task/{state}/{task_id}/requeue", json=body or {})

    def requeue_error_status(self, state, task_id, body=None):
        try:
            return self.requeue(state, task_id, body).status_code
        except Exception:
            return 500

    def pending(self, task_id):
        return json.loads((self.q / "pending" / f"{task_id}.json").read_text())

    def stages_detail(self, rec):
        return [h.get("detail", "") for h in rec["history"] if h.get("stage") == "partial-work"]


class TestPartialWorkKeep(RequeueBase):
    # Criterion 1: continuation under the limit, drop unset -> fields and kept line carried.
    def test_continuation_under_limit_keeps_fields_and_line(self):
        self.put("blocked", "keep-1", **self.continuation())
        r = self.requeue("blocked", "keep-1", {"agenticContinuationLimit": 3})
        self.assertEqual(r.status_code, 200)
        rec = self.pending("keep-1")
        for f in PARTIAL_FIELDS:
            self.assertIn(f, rec)
        self.assertEqual(rec["priorPartialDiff"], DIFF)
        self.assertEqual(rec["agenticContinuationNote"], "continue from line 40")
        self.assertEqual(rec["agenticContinuationCount"], 1)
        self.assertIs(rec["isAgenticContinuation"], True)
        self.assertEqual(self.stages_detail(rec), [f"partial work kept ({len(DIFF)} characters)"])

    # Criterion 2: same continuation through the apply-only path -> kept in the approved record.
    def test_apply_only_continuation_keeps_fields_in_approved_record(self):
        self.put(
            "blocked", "keep-apply",
            rawDiff="diff --git a/x b/x\n",
            localVerdict="approved",
            localVotes=[{"verdict": "APPROVE"}, {"verdict": "APPROVE"}],
            **self.continuation(blockedStage="apply"),
        )
        r = self.requeue("blocked", "keep-apply", {"agenticContinuationLimit": 3})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["to"], "approved")
        rec = json.loads((self.q / "approved" / "keep-apply.json").read_text())
        self.assertEqual(rec["priorPartialDiff"], DIFF)
        self.assertEqual(rec["agenticContinuationCount"], 1)
        self.assertEqual(self.stages_detail(rec), [f"partial work kept ({len(DIFF)} characters)"])


class TestPartialWorkDrop(RequeueBase):
    # Criterion 3: dropPartial true -> archive first, fields removed, drop line added.
    def test_drop_archives_diff_then_removes_fields(self):
        self.put("blocked", "drop-1", **self.continuation())
        r = self.requeue("blocked", "drop-1", {"agenticContinuationLimit": 3, "dropPartial": True})
        self.assertEqual(r.status_code, 200)
        archived = json.loads((self.q / "done" / "_archived_no_action" / "drop-1.dropped-partial.json").read_text())
        self.assertEqual(archived["priorPartialDiff"], DIFF)
        rec = self.pending("drop-1")
        for f in PARTIAL_FIELDS:
            self.assertNotIn(f, rec)
        self.assertEqual(self.stages_detail(rec), ["partial work dropped on request"])

    def test_archive_failure_writes_no_record(self):
        # A regular file where the archive directory must go makes the archive write fail.
        (self.q / "done").mkdir(parents=True)
        (self.q / "done" / "_archived_no_action").write_text("not a dir")
        self.put("blocked", "drop-fail", **self.continuation())
        status = self.requeue_error_status("blocked", "drop-fail", {"agenticContinuationLimit": 3, "dropPartial": True})
        self.assertGreaterEqual(status, 500)
        self.assertFalse((self.q / "pending" / "drop-fail.json").exists())
        self.assertFalse((self.q / "approved" / "drop-fail.json").exists())


class TestPartialWorkDismiss(RequeueBase):
    # Criterion 5: at or over the limit, or no limit supplied -> reason line, fields not carried.
    def test_at_limit_dismisses_with_reason(self):
        self.put("blocked", "dis-limit", **self.continuation(agenticContinuationCount=3))
        r = self.requeue("blocked", "dis-limit", {"agenticContinuationLimit": 3})
        self.assertEqual(r.status_code, 200)
        rec = self.pending("dis-limit")
        for f in PARTIAL_FIELDS:
            self.assertNotIn(f, rec)
        self.assertEqual(self.stages_detail(rec), ["partial work not kept: continuation limit reached"])

    def test_no_limit_supplied_dismisses_with_reason(self):
        self.put("blocked", "dis-nolimit", **self.continuation())
        r = self.requeue("blocked", "dis-nolimit")
        self.assertEqual(r.status_code, 200)
        rec = self.pending("dis-nolimit")
        for f in PARTIAL_FIELDS:
            self.assertNotIn(f, rec)
        self.assertEqual(self.stages_detail(rec), ["partial work not kept: no limit supplied"])

    def test_bad_dropPartial_is_400(self):
        self.put("blocked", "bad-drop", **self.continuation())
        r = self.requeue("blocked", "bad-drop", {"dropPartial": "yes"})
        self.assertEqual(r.status_code, 400)


class TestBaselineUnchanged(RequeueBase):
    # Criterion 4: a non-continuation record and a needs-clarification record keep today's shape, with no partial-work line.
    def test_non_continuation_has_no_partial_line_or_fields_even_with_drop(self):
        self.put("blocked", "plain-1")
        r = self.requeue("blocked", "plain-1", {"agenticContinuationLimit": 3, "dropPartial": True})
        self.assertEqual(r.status_code, 200)
        rec = self.pending("plain-1")
        self.assertEqual(rec["status"], "pending")
        self.assertEqual([h["stage"] for h in rec["history"]], ["created", "requeued"])
        for f in PARTIAL_FIELDS:
            self.assertNotIn(f, rec)
        self.assertFalse((self.q / "done" / "_archived_no_action" / "plain-1.dropped-partial.json").exists())

    def test_needs_clarification_record_is_unchanged_by_partial_work(self):
        self.put("needs-clarification", "nc-1", needsClarification={"question": "which?"}, **self.continuation())
        r = self.requeue("needs-clarification", "nc-1", {"agenticContinuationLimit": 3})
        self.assertEqual(r.status_code, 200)
        rec = self.pending("nc-1")
        self.assertEqual([h["stage"] for h in rec["history"]], ["created", "requeued"])
        self.assertEqual(self.stages_detail(rec), [])


if __name__ == "__main__":
    unittest.main()
