"""Tests for the needs-clarification answer flow (routes/task.py).

Covers the three cases called out by HUB0920:
  1. A fixture task answered through /api/task/needs-clarification/<id>/answer
     is moved out of needs-clarification with the answer in its history.
  2. A wrong project name returns an error naming the registered projects.
  3. A route answer that cannot be applied returns an error rather than
     answered:true.

Run: python -m unittest python.dashboard.routes.test_task -v
"""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

import app  # noqa: E402


class AnswerClarificationTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.queue = root / "queue"
        (self.queue / "needs-clarification").mkdir(parents=True)
        (self.queue / "adhoc").mkdir(parents=True)
        self._patches = [
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.object(app, "_record_manual_requeue", return_value=None),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _write_held_task(self, task_id, extra=None):
        task = {
            "id": task_id,
            "status": "blocked",
            "history": [{"stage": "exhausted", "at": "2026-09-13T13:15:12.955Z", "detail": "2/2 retries used"}],
            "promptContext": {"rawText": "original task text"},
            "needsClarification": {"reason": "design-decision", "openQuestions": "still relevant?"},
            **(extra or {}),
        }
        (self.queue / "needs-clarification" / f"{task_id}.json").write_text(json.dumps(task))
        return task

    # --- Case 1: answer moves the task out of needs-clarification with the answer in history ---

    def test_answered_task_is_moved_out_of_needs_clarification(self):
        self._write_held_task("t1")
        resp = self.client.post(
            "/api/task/needs-clarification/t1/answer",
            json={"answer": "use option A"},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertFalse(
            (self.queue / "needs-clarification" / "t1.json").exists(),
            "the source file must be removed",
        )
        self.assertTrue(
            (self.queue / "adhoc" / "t1.json").is_file(),
            "the task must land in adhoc/ for a fresh draft pass",
        )

    def test_answered_task_carries_the_answer_in_prompt_context_raw_text(self):
        self._write_held_task("t1")
        self.client.post(
            "/api/task/needs-clarification/t1/answer",
            json={"answer": "use option A"},
        )
        data = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        self.assertIn(
            "use option A",
            data["promptContext"]["rawText"],
            "the answer must be folded into promptContext.rawText",
        )
        self.assertIn(
            "HUMAN DESIGN DECISION",
            data["promptContext"]["rawText"],
            "the answer block must be tagged with the human-decision header",
        )

    def test_answered_task_has_a_needs_clarification_resolved_history_event(self):
        self._write_held_task("t1")
        self.client.post(
            "/api/task/needs-clarification/t1/answer",
            json={"answer": "use option A"},
        )
        data = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        stages = [h.get("stage") for h in data.get("history") or []]
        self.assertIn(
            "needs-clarification-resolved",
            stages,
            "history must record that the clarification was answered",
        )

    # --- Case 2: wrong project name returns an error naming the registered projects ---

    def test_wrong_project_name_returns_400_naming_registered_projects(self):
        self._write_held_task("t1")
        resp = self.client.post(
            "/api/task/needs-clarification/t1/answer",
            json={"answer": "use option A", "project": "no-such-project"},
        )
        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn(
            "valid projects",
            body.get("description", "").lower(),
            "the error must name the registered projects so the caller can pick one",
        )
        # The source file is untouched on a validation failure.
        self.assertTrue(
            (self.queue / "needs-clarification" / "t1.json").exists(),
            "nothing must change when the project is invalid",
        )

    # --- Case 3: a route answer that cannot be applied returns an error rather than answered:true ---

    def test_answer_on_a_task_that_does_not_exist_returns_404_not_answered_true(self):
        resp = self.client.post(
            "/api/task/needs-clarification/does-not-exist/answer",
            json={"answer": "use option A"},
        )
        self.assertEqual(resp.status_code, 404)
        body = json.loads(resp.get_data(as_text=True))
        self.assertNotIn("answered", body, "must not report answered:true for a missing task")

    def test_answer_with_empty_body_returns_400_not_answered_true(self):
        self._write_held_task("t1")
        resp = self.client.post(
            "/api/task/needs-clarification/t1/answer",
            json={"answer": ""},
        )
        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertNotIn("answered", body, "must not report answered:true for a rejected answer")



class RequeueCauseFixedTest(AnswerClarificationTest):
    """POST /api/task/needs-clarification/<id>/requeue with {"causeFixed": ...} for an adhoc-shaped task."""

    def _adhoc(self, task_id, extra=None):
        return self._write_held_task(task_id, {"domain": "adhoc", "source": "manual", "premiumPriority": True, "blockedReason": "old", **(extra or {})})

    def test_without_cause_fixed_an_adhoc_task_is_still_refused_and_stays_where_it_is(self):
        self._adhoc("t1")
        for body in ({}, {"force": True}, {"causeFixed": "   "}, {"causeFixed": 7}):
            resp = self.client.post("/api/task/needs-clarification/t1/requeue", json=body)
            self.assertEqual(resp.status_code, 400, body)
            self.assertIn("adhoc-shaped", resp.get_data(as_text=True))
        self.assertTrue((self.queue / "needs-clarification" / "t1.json").exists())
        self.assertFalse((self.queue / "adhoc" / "t1.json").exists())

    def test_with_cause_fixed_it_moves_to_adhoc_with_a_clean_slate_a_note_and_its_premium(self):
        self._adhoc("t1")
        resp = self.client.post("/api/task/needs-clarification/t1/requeue", json={"force": True, "causeFixed": "fix revision-commentary-replaced-draft is merged and its replay passed"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertEqual(resp.get_json(), {"id": "t1", "requeued": True, "to": "adhoc"})
        self.assertFalse((self.queue / "needs-clarification" / "t1.json").exists())
        moved = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        self.assertEqual(moved["status"], "pending")
        self.assertNotIn("blockedReason", moved)
        self.assertIs(moved["premiumPriority"], True)
        text = moved["promptContext"]["rawText"]
        self.assertTrue(text.startswith("original task text"))
        self.assertIn("the earlier attempt stalled on a cause that has since been fixed: fix revision-commentary-replaced-draft is merged and its replay passed", text)
        self.assertIn("No decision is needed from anyone.", text)
        self.assertNotIn("HUMAN DESIGN DECISION", text)
        self.assertEqual(moved["history"][-1]["stage"], "needs-clarification-cause-fixed")
        self.assertNotIn("answer", moved.get("needsClarification") or {})

    def test_a_task_already_in_adhoc_is_a_409_and_nothing_moves(self):
        self._adhoc("t1")
        (self.queue / "adhoc" / "t1.json").write_text(json.dumps({"id": "t1"}))
        resp = self.client.post("/api/task/needs-clarification/t1/requeue", json={"causeFixed": "fixed"})
        self.assertEqual(resp.status_code, 409)
        self.assertTrue((self.queue / "needs-clarification" / "t1.json").exists())
        self.assertEqual(json.loads((self.queue / "adhoc" / "t1.json").read_text()), {"id": "t1"})

    def test_a_long_cause_is_cut_and_the_derived_task_shape_counts_as_adhoc(self):
        self._write_held_task("t2", {"source": "derived_task"})
        resp = self.client.post("/api/task/needs-clarification/t2/requeue", json={"causeFixed": "x" * 2000})
        self.assertEqual(resp.status_code, 200)
        moved = json.loads((self.queue / "adhoc" / "t2.json").read_text())
        self.assertIn("x" * 600, moved["promptContext"]["rawText"])
        self.assertNotIn("x" * 601, moved["promptContext"]["rawText"])

    def test_cause_fixed_with_feedback_appends_to_priorRejectionFeedback_and_history(self):
        self._adhoc("t1")
        resp = self.client.post(
            "/api/task/needs-clarification/t1/requeue",
            json={"force": True, "causeFixed": "the fix merged", "feedback": "the model still ignored the spec"},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        moved = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        self.assertEqual(
            moved["priorRejectionFeedback"],
            ["the model still ignored the spec"],
            "feedback must be the last entry of priorRejectionFeedback",
        )
        stages_with_events = [h for h in moved["history"] if h.get("stage") == "needs-clarification-cause-fixed"]
        self.assertEqual(len(stages_with_events), 1)
        self.assertEqual(
            stages_with_events[0]["requeueFeedback"],
            "the model still ignored the spec",
            "the history event must carry requeueFeedback",
        )

    def test_cause_fixed_without_feedback_leaves_priorRejectionFeedback_unchanged(self):
        self._adhoc("t1", extra={"priorRejectionFeedback": ["earlier feedback"]})
        resp = self.client.post(
            "/api/task/needs-clarification/t1/requeue",
            json={"force": True, "causeFixed": "the fix merged"},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        moved = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        self.assertEqual(
            moved.get("priorRejectionFeedback"),
            ["earlier feedback"],
            "no new entry should be added when no feedback is provided",
        )
        cause_fixed_events = [h for h in moved["history"] if h.get("stage") == "needs-clarification-cause-fixed"]
        self.assertEqual(len(cause_fixed_events), 1)
        self.assertNotIn(
            "requeueFeedback",
            cause_fixed_events[0],
            "the history event must not carry requeueFeedback when none was supplied",
        )

    def test_cause_fixed_with_feedback_appends_to_existing_priorRejectionFeedback(self):
        self._adhoc(
            "t1",
            extra={"priorRejectionFeedback": ["first rejection reason", "second rejection reason"]},
        )
        resp = self.client.post(
            "/api/task/needs-clarification/t1/requeue",
            json={"force": True, "causeFixed": "the fix merged", "feedback": "third feedback"},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        moved = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        self.assertEqual(
            moved["priorRejectionFeedback"],
            ["first rejection reason", "second rejection reason", "third feedback"],
            "the two existing entries must be preserved and the new feedback appended",
        )


if __name__ == "__main__":
    unittest.main()
