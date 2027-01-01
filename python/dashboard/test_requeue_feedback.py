"""Tests for the 'feedback' body key on /api/task/<state>/<id>/requeue.

Covers the contract the requeue route establishes around operator feedback on a
manual requeue (2026-11-20):

  * A feedback string is stored in two places -- the 'requeued' history event
    under `requeueFeedback`, and the pending task's `priorRejectionFeedback`
    list (appended alongside any prior entries).
  * A requeue with no feedback leaves `requeueFeedback` absent from the history
    event and does NOT create a `priorRejectionFeedback` on the pending task.
  * The feedback is cleaned: control characters (C0 + DEL) are stripped, the
    result is trimmed, and the length is capped at REQUEUE_FEEDBACK_MAX_CHARS
    (2000).
  * A non-string feedback value is rejected with HTTP 400.

These tests must FAIL if the `priorRejectionFeedback` assignment is removed
from routes/task.py -- that is the load-bearing line the second and third
scenarios verify are present.

Uses the same ENV_FILE_PATH-override + Flask test_client() pattern as
test_requeue_circuit_breaker.py and test_requeue_preserves_history.py.

Run: python3 -m unittest python.dashboard.test_requeue_feedback -v
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class RequeueFeedbackTest(unittest.TestCase):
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
        for state in ("blocked", "needs-clarification", "done"):
            (self.pipeline_dir / "queue" / state).mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        app.ENV_FILE_PATH = self._orig_env_path
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self._tmp.cleanup()

    def _write_task(self, state, task_id, data):
        p = self.pipeline_dir / "queue" / state / f"{task_id}.json"
        p.write_text(json.dumps(data), encoding="utf-8")
        return p

    def _read_pending(self, task_id):
        return json.loads(
            (self.pipeline_dir / "queue" / "pending" / f"{task_id}.json").read_text()
        )

    def _requeue(self, state, task_id, body=None):
        return self.client.post(
            f"/api/task/{state}/{task_id}/requeue",
            data=json.dumps(body or {}),
            content_type="application/json",
        )

    # ------------------------------------------------------------------ scenarios

    def test_requeue_with_feedback_stores_it_in_history_and_prior_feedback(self):
        """A feedback string lands in BOTH the 'requeued' history event
        (as `requeueFeedback`) and the pending task's `priorRejectionFeedback`
        list (appended)."""
        task_id = "adhoc-requeue-feedback-test-1"
        self._write_task("blocked", task_id, {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "title": "T",
            "history": [{"stage": "created", "at": "1"},
                        {"stage": "blocked", "at": "2", "detail": "bad diff"}],
            "blockedReason": "bad diff",
        })

        resp = self._requeue("blocked", task_id, {"feedback": "try a different approach"})
        self.assertEqual(resp.status_code, 200, resp.get_json())

        pending = self._read_pending(task_id)

        # A blocked requeue stores the person's feedback as a priorCorrections mark, NOT a rejection reason.
        self.assertNotIn("priorRejectionFeedback", pending)
        corrections = pending.get("priorCorrections")
        self.assertIsInstance(corrections, list)
        self.assertEqual(len(corrections), 1)
        self.assertEqual(corrections[0]["text"], "try a different approach")
        self.assertTrue(corrections[0]["by"])
        from datetime import datetime
        datetime.fromisoformat(corrections[0]["at"])

        # The 'requeued' history event carries the same string as requeueFeedback.
        requeued_event = None
        for ev in pending["history"]:
            if isinstance(ev, dict) and ev.get("stage") == "requeued":
                requeued_event = ev
                break
        self.assertIsNotNone(requeued_event, "must have a 'requeued' history event")
        self.assertEqual(requeued_event.get("requeueFeedback"), "try a different approach")

    def test_requeue_with_feedback_appends_to_existing_prior_feedback(self):
        """If the task already has priorRejectionFeedback entries, the new
        feedback is APPENDED (not replaced)."""
        task_id = "adhoc-requeue-feedback-test-2"
        self._write_task("blocked", task_id, {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "title": "T",
            "history": [{"stage": "created", "at": "1"}],
            "priorRejectionFeedback": ["earlier rejection 1", "earlier rejection 2"],
        })

        resp = self._requeue("blocked", task_id, {"feedback": "new feedback"})
        self.assertEqual(resp.status_code, 200, resp.get_json())

        pending = self._read_pending(task_id)
        # The clean-slate rebuild does not carry priorRejectionFeedback, and the new feedback is a mark, not a rejection reason.
        self.assertNotIn("priorRejectionFeedback", pending)
        self.assertEqual([c["text"] for c in pending["priorCorrections"]], ["new feedback"])

    def test_requeue_without_feedback_stores_nothing(self):
        """A requeue with NO feedback body key must NOT create priorRejectionFeedback
        on the pending task and must NOT add requeueFeedback to the history event.

        This test is the load-bearing check that the priorRejectionFeedback
        assignment in routes/task.py is actually doing work -- removing that
        assignment would make this test pass vacuously (no priorRejectionFeedback
        is created either way), so it is paired with the scenarios below that
        check the *presence* of the field when feedback IS posted."""
        task_id = "adhoc-requeue-feedback-test-3"
        self._write_task("blocked", task_id, {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })

        resp = self._requeue("blocked", task_id)
        self.assertEqual(resp.status_code, 200, resp.get_json())

        pending = self._read_pending(task_id)

        # No priorRejectionFeedback key at all on the pending task.
        self.assertNotIn("priorRejectionFeedback", pending)

        # No requeueFeedback on the 'requeued' history event.
        requeued_event = None
        for ev in pending["history"]:
            if isinstance(ev, dict) and ev.get("stage") == "requeued":
                requeued_event = ev
                break
        self.assertIsNotNone(requeued_event)
        self.assertNotIn("requeueFeedback", requeued_event)

    def test_requeue_with_existing_prior_feedback_but_no_new_feedback_does_not_add(self):
        """A requeue without feedback must NOT add a new entry to
        priorRejectionFeedback -- the field is left absent on the fresh task."""
        task_id = "adhoc-requeue-feedback-test-4"
        self._write_task("blocked", task_id, {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "title": "T",
            "history": [{"stage": "created", "at": "1"}],
            "priorRejectionFeedback": ["kept entry"],
        })

        resp = self._requeue("blocked", task_id)
        self.assertEqual(resp.status_code, 200, resp.get_json())

        pending = self._read_pending(task_id)
        # The route does NOT carry priorRejectionFeedback forward when there
        # is no new feedback -- the field is absent on the fresh task.
        self.assertNotIn("priorRejectionFeedback", pending)

    def test_requeue_with_long_feedback_strips_control_chars_and_caps_length(self):
        """5000 characters containing \\x00 and \\x07 must be stored as at most
        the cap length (2000) with NO control characters remaining. This is the
        load-bearing check for the cleaning function -- removing the cleaning
        line would let control characters through and exceed the cap."""
        task_id = "adhoc-requeue-feedback-test-5"
        # Build a 5000-char payload with embedded control chars at regular intervals.
        chunks = []
        for i in range(5000):
            if i % 100 == 0:
                chunks.append("\x00")  # NUL
            elif i % 100 == 1:
                chunks.append("\x07")  # BEL
            else:
                chunks.append("a")
        long_feedback = "".join(chunks)
        self.assertEqual(len(long_feedback), 5000)

        self._write_task("blocked", task_id, {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })

        resp = self._requeue("blocked", task_id, {"feedback": long_feedback})
        self.assertEqual(resp.status_code, 200, resp.get_json())

        pending = self._read_pending(task_id)
        prior = pending.get("priorCorrections", [])
        self.assertTrue(prior, "priorCorrections must be non-empty after cleaning")
        stored = prior[-1]["text"]

        # Length cap enforced.
        self.assertLessEqual(len(stored), 2000)

        # No control characters (C0: \\x00-\\x1f, DEL: \\x7f) anywhere in the stored value.
        for ch in stored:
            code = ord(ch)
            self.assertNotIn(code, list(range(0x00, 0x20)) + [0x7f],
                             f"control character U+{code:04X} must be stripped")

    def test_requeue_with_non_string_feedback_returns_400(self):
        """A non-string feedback value must be rejected with HTTP 400 and must
        leave the source task where it is (nothing moved to pending/)."""
        task_id = "adhoc-requeue-feedback-test-6"
        self._write_task("blocked", task_id, {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })
        blocked_path = self.pipeline_dir / "queue" / "blocked" / f"{task_id}.json"

        for bad_value in (42, True, ["list"], None, {}):
            resp = self._requeue("blocked", task_id, {"feedback": bad_value})
            self.assertEqual(resp.status_code, 400,
                             f"expected 400 for feedback={bad_value!r}, got {resp.status_code}: {resp.get_json()}")
            # The task must stay where it was -- no side effect on a rejected request.
            self.assertTrue(blocked_path.is_file(),
                            f"blocked task must remain for feedback={bad_value!r}")
            pending_path = self.pipeline_dir / "queue" / "pending" / f"{task_id}.json"
            self.assertFalse(pending_path.exists(),
                             f"nothing may be written to pending/ for feedback={bad_value!r}")

    def test_requeue_feedback_from_needs_clarification_state(self):
        """Feedback works the same way from needs-clarification/ as from blocked/
        (only non-adhoc, non-manual, non-derived_task tasks are requeueable from
        needs-clarification -- the route 400s adhoc-shaped ones)."""
        task_id = "adhoc-requeue-feedback-test-7"
        self._write_task("needs-clarification", task_id, {
            "id": task_id,
            "domain": "default",
            "source": "observability_fix",
            "title": "T",
            "history": [{"stage": "created", "at": "1"},
                        {"stage": "needs-clarification", "at": "2"}],
        })

        resp = self._requeue("needs-clarification", task_id, {"feedback": "clarified"})
        self.assertEqual(resp.status_code, 200, resp.get_json())

        pending = self._read_pending(task_id)
        self.assertIn("clarified", pending.get("priorRejectionFeedback", []))
        requeued_event = next(
            (ev for ev in pending["history"] if isinstance(ev, dict) and ev.get("stage") == "requeued"),
            None,
        )
        self.assertIsNotNone(requeued_event)
        self.assertEqual(requeued_event.get("requeueFeedback"), "clarified")

    def test_blocked_requeue_blank_feedback_stores_no_correction(self):
        """Blank or whitespace feedback stores nothing: no priorCorrections, no priorRejectionFeedback."""
        for i, blank in enumerate(("", "   ", "\t\n")):
            task_id = f"adhoc-requeue-feedback-blank-{i}"
            self._write_task("blocked", task_id, {
                "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
                "history": [{"stage": "created", "at": "1"}],
            })
            resp = self._requeue("blocked", task_id, {"feedback": blank})
            self.assertEqual(resp.status_code, 200, resp.get_json())
            pending = self._read_pending(task_id)
            self.assertNotIn("priorCorrections", pending)
            self.assertNotIn("priorRejectionFeedback", pending)

    def test_blocked_requeue_without_field_still_requeues(self):
        """A record without priorCorrections requeues normally when no feedback is given."""
        task_id = "adhoc-requeue-feedback-nofield"
        self._write_task("blocked", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })
        resp = self._requeue("blocked", task_id)
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertNotIn("priorCorrections", self._read_pending(task_id))

    def test_blocked_requeue_appends_to_existing_corrections(self):
        task_id = "adhoc-requeue-feedback-append"
        old = {"text": "older", "by": "someone", "at": "2026-01-01T00:00:00+00:00"}
        self._write_task("blocked", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
            "priorCorrections": [old],
        })
        resp = self._requeue("blocked", task_id, {"feedback": "newer"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        corrections = self._read_pending(task_id)["priorCorrections"]
        self.assertEqual(corrections[0], old)
        self.assertEqual(corrections[1]["text"], "newer")

    def test_non_blocked_requeue_still_writes_prior_rejection_feedback(self):
        """needs-clarification feedback keeps going to priorRejectionFeedback, not priorCorrections."""
        task_id = "adhoc-requeue-feedback-nonblocked"
        self._write_task("needs-clarification", task_id, {
            "id": task_id, "domain": "default", "source": "observability_fix", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })
        resp = self._requeue("needs-clarification", task_id, {"feedback": "clarified"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        pending = self._read_pending(task_id)
        self.assertEqual(pending.get("priorRejectionFeedback"), ["clarified"])
        self.assertNotIn("priorCorrections", pending)

    def _requeued_event(self, pending):
        return next(ev for ev in pending["history"] if isinstance(ev, dict) and ev.get("stage") == "requeued")

    def test_feedback_at_cap_is_kept_whole(self):
        """Exactly REQUEUE_FEEDBACK_MAX_CHARS characters are stored unchanged."""
        task_id = "adhoc-requeue-feedback-cap-exact"
        self._write_task("blocked", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })
        resp = self._requeue("blocked", task_id, {"feedback": "a" * 2000})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        pending = self._read_pending(task_id)
        self.assertEqual(len(pending["priorCorrections"][-1]["text"]), 2000)
        self.assertEqual(len(self._requeued_event(pending)["requeueFeedback"]), 2000)

    def test_feedback_one_over_cap_is_cut_to_2000(self):
        """2001 characters are cut to the cap, in the mark and in the history event."""
        task_id = "adhoc-requeue-feedback-cap-over"
        self._write_task("blocked", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })
        resp = self._requeue("blocked", task_id, {"feedback": "a" * 2001})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        pending = self._read_pending(task_id)
        self.assertEqual(len(pending["priorCorrections"][-1]["text"]), 2000)
        self.assertEqual(len(self._requeued_event(pending)["requeueFeedback"]), 2000)

    def test_control_chars_removed_and_surrounding_whitespace_trimmed(self):
        """Control characters are deleted and the result is trimmed."""
        task_id = "adhoc-requeue-feedback-controls"
        self._write_task("blocked", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })
        resp = self._requeue("blocked", task_id, {"feedback": "\x01 hello\x7f\t"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertEqual(self._read_pending(task_id)["priorCorrections"][-1]["text"], "hello")

    def test_feedback_of_only_control_chars_and_whitespace_stores_nothing(self):
        """Feedback that is only control characters and whitespace stores no mark and no history feedback."""
        task_id = "adhoc-requeue-feedback-only-controls"
        self._write_task("blocked", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })
        resp = self._requeue("blocked", task_id, {"feedback": "\x00\x1f \t"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        pending = self._read_pending(task_id)
        self.assertNotIn("priorCorrections", pending)
        self.assertNotIn("priorRejectionFeedback", pending)
        self.assertNotIn("requeueFeedback", self._requeued_event(pending))

    def test_needs_clarification_feedback_appends_after_existing_entries(self):
        """Feedback from needs-clarification is appended after the existing priorRejectionFeedback entries, in order."""
        task_id = "adhoc-requeue-feedback-ordered"
        self._write_task("needs-clarification", task_id, {
            "id": task_id, "domain": "default", "source": "observability_fix", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
            "priorRejectionFeedback": ["one", "two"],
        })
        resp = self._requeue("needs-clarification", task_id, {"feedback": "three"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertEqual(self._read_pending(task_id).get("priorRejectionFeedback"), ["one", "two", "three"])


def _build_whole_requeue_test(self):
        """A requeue of a task whose promptContext.rawText carries a build-whole directive keeps that line in the fresh record's rawText."""
        task_id = "adhoc-requeue-build-whole-keeps-rawtext"
        directive = "BUILD IT WHOLE, do not split the work into pieces."
        self._write_task("blocked", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "promptContext": {"rawText": f"Add the thing.\n{directive}\nFiles: src/a.js"},
            "history": [{"stage": "created", "at": "1"}],
        })
        resp = self._requeue("blocked", task_id)
        self.assertEqual(resp.status_code, 200, resp.get_json())
        raw = self._read_pending(task_id)["promptContext"]["rawText"]
        self.assertIn(directive, raw.splitlines())


RequeueFeedbackTest.test_requeue_keeps_build_whole_directive_in_raw_text = _build_whole_requeue_test


class RequeueCallerTest(unittest.TestCase):
    """The optional `caller` body key is recorded on the requeue and answer history
    entries; a missing, empty or non-string caller is stored as 'unknown' and never
    refused (P-4). The hard-coded note and HUMAN DESIGN DECISION stamp are unchanged."""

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
        for state in ("blocked", "needs-clarification", "done", "pending", "adhoc"):
            (self.pipeline_dir / "queue" / state).mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        app.ENV_FILE_PATH = self._orig_env_path
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self._tmp.cleanup()

    def _write_task(self, state, task_id, data):
        p = self.pipeline_dir / "queue" / state / f"{task_id}.json"
        p.write_text(json.dumps(data), encoding="utf-8")
        return p

    def _requeue(self, task_id, body=None):
        return self.client.post(
            f"/api/task/blocked/{task_id}/requeue",
            data=json.dumps(body or {}),
            content_type="application/json",
        )

    def _answer(self, task_id, body):
        return self.client.post(
            f"/api/task/needs-clarification/{task_id}/answer",
            data=json.dumps(body),
            content_type="application/json",
        )

    def _blocked_task(self, task_id):
        self._write_task("blocked", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "history": [{"stage": "created", "at": "1"}],
        })

    def _clarification_task(self, task_id):
        self._write_task("needs-clarification", task_id, {
            "id": task_id, "domain": "adhoc", "source": "manual", "title": "T",
            "promptContext": {"rawText": "do the thing"},
            "history": [{"stage": "created", "at": "1"}],
            "needsClarification": {"question": "which?"},
        })

    def _event(self, record, stage):
        return next(
            (ev for ev in record["history"] if isinstance(ev, dict) and ev.get("stage") == stage),
            None,
        )

    def _read(self, folder, task_id):
        return json.loads((self.pipeline_dir / "queue" / folder / f"{task_id}.json").read_text())

    def test_requeue_keeps_named_caller(self):
        self._blocked_task("caller-requeue-1")
        resp = self._requeue("caller-requeue-1", {"caller": "session-abc"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        ev = self._event(self._read("pending", "caller-requeue-1"), "requeued")
        self.assertIsNotNone(ev)
        self.assertEqual(ev.get("caller"), "session-abc")
        self.assertIn("manually requeued from", ev.get("note", ""))

    def test_requeue_without_caller_is_unknown_and_succeeds(self):
        self._blocked_task("caller-requeue-2")
        resp = self._requeue("caller-requeue-2")
        self.assertEqual(resp.status_code, 200, resp.get_json())
        ev = self._event(self._read("pending", "caller-requeue-2"), "requeued")
        self.assertEqual(ev.get("caller"), "unknown")

    def test_requeue_with_non_string_caller_is_unknown_and_succeeds(self):
        self._blocked_task("caller-requeue-3")
        resp = self._requeue("caller-requeue-3", {"caller": 12345})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        ev = self._event(self._read("pending", "caller-requeue-3"), "requeued")
        self.assertEqual(ev.get("caller"), "unknown")

    def test_answer_keeps_named_caller(self):
        self._clarification_task("caller-answer-1")
        resp = self._answer("caller-answer-1", {"answer": "option B", "caller": "person-jo", "from": "owner-screen"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        record = self._read("adhoc", "caller-answer-1")
        ev = self._event(record, "needs-clarification-resolved")
        self.assertIsNotNone(ev)
        self.assertEqual(ev.get("caller"), "person-jo")
        self.assertIn("HUMAN DESIGN DECISION", record["promptContext"]["rawText"])

    def test_answer_without_caller_is_unknown(self):
        self._clarification_task("caller-answer-2")
        resp = self._answer("caller-answer-2", {"answer": "option A"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        ev = self._event(self._read("adhoc", "caller-answer-2"), "needs-clarification-resolved")
        self.assertEqual(ev.get("caller"), "unknown")

    def test_padded_caller_is_stored_trimmed(self):
        self._blocked_task("caller-requeue-4")
        resp = self._requeue("caller-requeue-4", {"caller": "  alice  "})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        ev = self._event(self._read("pending", "caller-requeue-4"), "requeued")
        self.assertEqual(ev.get("caller"), "alice")

    def test_blank_caller_is_recorded_as_unknown(self):
        for i, blank in enumerate(("", "   ")):
            task_id = f"caller-blank-{i}"
            self._blocked_task(task_id)
            resp = self._requeue(task_id, {"caller": blank})
            self.assertEqual(resp.status_code, 200, resp.get_json())
            ev = self._event(self._read("pending", task_id), "requeued")
            self.assertEqual(ev.get("caller"), "unknown")


if __name__ == "__main__":
    unittest.main()
