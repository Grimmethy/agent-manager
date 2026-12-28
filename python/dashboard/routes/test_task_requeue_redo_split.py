"""The dashboard requeue route (api_task_requeue) redoes a rejected split with the reviewers' reasons:
redoSplit True and the REJECT reason in priorRejectionFeedback. Fixtures only: no network, no model call.

Run: python3 -m unittest python/dashboard/routes/test_task_requeue_redo_split.py -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import app  # noqa: E402
from routes.task import REQUEUE_FEEDBACK_MAX_CHARS, _clean_requeue_feedback  # noqa: E402

# Longer than the 220-character repeated-blocker preview, so the test proves the reason is kept whole.
LONG_REASON = (
    "REJECT: piece 2 depends on piece 3. "
    + "The schema change lands after the code that reads it, so the split order is wrong. " * 6
)


class TestRequeueRedoSplit(unittest.TestCase):
    def setUp(self):
        self.pipe = Path(tempfile.mkdtemp())
        self.q = self.pipe / "queue"
        self.client = app.app.test_client()
        p = mock.patch.object(app, "queue_dir", return_value=self.q)
        p.start()
        self.addCleanup(p.stop)

    def put(self, state, task_id, rawText="Build the feature.\nFiles: src/a.js, src/b.js, src/c.js", **extra):
        d = self.q / state
        d.mkdir(parents=True, exist_ok=True)
        rec = {
            "id": task_id,
            "domain": "core",
            "source": "adhoc",
            "title": "big feature",
            "status": "blocked",
            "createdAt": "2026-12-20T00:00:00Z",
            "promptContext": {"rawText": rawText},
            "history": [{"stage": "created", "at": "x"}],
            **extra,
        }
        (d / f"{task_id}.json").write_text(json.dumps(rec))

    def split_block(self, **extra):
        return dict(
            adhocResolution="decompose",
            blockedStage="review",
            blockedReason=LONG_REASON,
            subTaskProposals=[{"title": "one"}, {"title": "two"}],
            **extra,
        )

    def requeue(self, state, task_id, body=None):
        return self.client.post(f"/api/task/{state}/{task_id}/requeue", json=body or {})

    def pending(self, task_id):
        return json.loads((self.q / "pending" / f"{task_id}.json").read_text())

    # (a) a rejected split gets redoSplit and the full REJECT reason
    def test_a_blocked_rejected_split_splits_again_with_the_reason(self):
        self.put("blocked", "split-a", **self.split_block())
        r = self.requeue("blocked", "split-a")
        self.assertEqual(r.status_code, 200)
        rec = self.pending("split-a")
        self.assertIs(rec["redoSplit"], True)
        self.assertEqual(rec["priorRejectionFeedback"][0], LONG_REASON)

    def test_a_needs_clarification_variant_splits_again_with_the_reason(self):
        self.put("needs-clarification", "split-nc", **self.split_block())
        r = self.requeue("needs-clarification", "split-nc")
        self.assertEqual(r.status_code, 200)
        rec = self.pending("split-nc")
        self.assertIs(rec["redoSplit"], True)
        self.assertEqual(rec["priorRejectionFeedback"][0], LONG_REASON)

    def test_a_typed_feedback_follows_the_reason(self):
        self.put("blocked", "split-typed", **self.split_block())
        r = self.requeue("blocked", "split-typed", {"feedback": "split by layer"})
        self.assertEqual(r.status_code, 200)
        rec = self.pending("split-typed")
        self.assertIs(rec["redoSplit"], True)
        self.assertEqual(rec["priorRejectionFeedback"], [LONG_REASON, "split by layer"])

    # (b) a record blocked for another reason gets no redoSplit
    def test_b_record_blocked_for_another_reason_gets_no_redo_split(self):
        self.put("blocked", "split-b", adhocResolution="decompose", blockedStage="apply", blockedReason="apply failed")
        r = self.requeue("blocked", "split-b")
        self.assertEqual(r.status_code, 200)
        rec = self.pending("split-b")
        self.assertNotIn("redoSplit", rec)

    # (c) a record whose last draft was a diff gets no redoSplit
    def test_c_record_whose_last_draft_was_a_diff_gets_no_redo_split(self):
        self.put("blocked", "split-c", **self.split_block(rawDiff="diff --git a/src/a.js b/src/a.js\n+1\n"))
        r = self.requeue("blocked", "split-c")
        self.assertEqual(r.status_code, 200)
        rec = self.pending("split-c")
        self.assertNotIn("redoSplit", rec)
        self.assertNotIn("priorRejectionFeedback", rec)

    # (d) a leaf or one-file record keeps today's pending shape
    def test_d_leaf_record_keeps_today_shape(self):
        self.put(
            "blocked", "split-leaf",
            rawText="A piece of a larger feature.\nFiles: src/a.js",
            **self.split_block(),
        )
        data = json.loads((self.q / "blocked" / "split-leaf.json").read_text())
        data["promptContext"]["decomposedFrom"] = "parent-task"
        (self.q / "blocked" / "split-leaf.json").write_text(json.dumps(data))
        r = self.requeue("blocked", "split-leaf")
        self.assertEqual(r.status_code, 200)
        rec = self.pending("split-leaf")
        self.assertNotIn("redoSplit", rec)
        self.assertNotIn("priorRejectionFeedback", rec)

    def test_d_one_file_record_keeps_today_shape(self):
        self.put(
            "blocked", "split-one",
            rawText="Fix one thing.\nFiles: src/only.js",
            **self.split_block(shape={"class": "one-file-fix", "reasons": ["names one source file"]}),
        )
        r = self.requeue("blocked", "split-one")
        self.assertEqual(r.status_code, 200)
        rec = self.pending("split-one")
        self.assertNotIn("redoSplit", rec)
        self.assertNotIn("priorRejectionFeedback", rec)


    # (e) typed control characters are stripped on a split route (the route-level twin of the helper test below)
    def test_e_typed_control_chars_are_stripped_on_a_split(self):
        self.put("blocked", "split-ctrl", **self.split_block())
        r = self.requeue("blocked", "split-ctrl", {"feedback": "split\x00 by\x07 layer"})
        self.assertEqual(r.status_code, 200)
        rec = self.pending("split-ctrl")
        self.assertEqual(rec["priorRejectionFeedback"], [LONG_REASON, "split by layer"])

    # (f) blank typed feedback on a plain record stores no entry (kills the `or None` mutant: "" would be stored)
    def test_f_blank_typed_feedback_on_a_plain_record_adds_no_entry(self):
        self.put("needs-clarification", "plain-blank", blockedReason="needs info")
        r = self.requeue("needs-clarification", "plain-blank", {"feedback": "  \x01  "})
        self.assertEqual(r.status_code, 200)
        rec = self.pending("plain-blank")
        self.assertNotIn("priorRejectionFeedback", rec)


class TestCleanRequeueFeedback(unittest.TestCase):
    def test_control_chars_and_del_are_removed(self):
        self.assertEqual(_clean_requeue_feedback("split\x00 by\x07 layer"), "split by layer")
        self.assertEqual(_clean_requeue_feedback("\x7fgo\x1f"), "go")

    def test_result_is_capped_at_the_max_length(self):
        self.assertEqual(len(_clean_requeue_feedback("x" * 2500)), REQUEUE_FEEDBACK_MAX_CHARS)

    def test_empty_after_cleaning_is_none_not_empty_string(self):
        self.assertIsNone(_clean_requeue_feedback(""))
        self.assertIsNone(_clean_requeue_feedback("  \x01  "))


if __name__ == "__main__":
    unittest.main()
