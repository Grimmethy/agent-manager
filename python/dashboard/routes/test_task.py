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


class BlockedRequeueContinuationTest(unittest.TestCase):
    DIFF = "diff --git a/x.py b/x.py\n+print('partial')\n"

    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.queue = Path(self._tmp.name) / "queue"
        for d in ("blocked", "pending"):
            (self.queue / d).mkdir(parents=True)
        task_mod = sys.modules[app.app.view_functions["task-bp.api_task_requeue"].__module__]
        self._patches = [
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.object(app, "_record_manual_requeue", return_value=None),
            mock.patch.object(task_mod, "_enqueue_dispatch", return_value=None),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _write_blocked(self, task_id, continuation):
        task = {
            "id": task_id,
            "status": "blocked",
            "title": "t",
            "blockedReason": "review rejected",
            "history": [{"stage": "blocked", "at": "2026-01-01T00:00:00+00:00"}],
            "promptContext": {"rawText": "do the thing"},
        }
        if continuation:
            task.update({
                "priorPartialDiff": self.DIFF,
                "agenticContinuationNote": "first pass",
                "agenticContinuationCount": 1,
                "isAgenticContinuation": True,
            })
        (self.queue / "blocked" / f"{task_id}.json").write_text(json.dumps(task))

    def _requeue(self, task_id, body):
        return self.client.post(f"/api/task/blocked/{task_id}/requeue", json=body)

    def _pending(self, task_id):
        return json.loads((self.queue / "pending" / f"{task_id}.json").read_text())

    def test_continuation_with_feedback_keeps_partial_work(self):
        self._write_blocked("c1", continuation=True)
        resp = self._requeue("c1", {"feedback": "use the other file"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIs(body["partialKept"], True)
        self.assertTrue(body["resumes"])
        pending = self._pending("c1")
        self.assertEqual(pending["priorPartialDiff"], self.DIFF)
        self.assertEqual(pending["agenticContinuationNote"].split("\n")[0], "first pass")
        self.assertIn("Operator feedback: use the other file", pending["agenticContinuationNote"])
        self.assertIs(pending["isAgenticContinuation"], True)

    def test_fresh_continuation_discards_partial_work_into_history(self):
        self._write_blocked("c2", continuation=True)
        resp = self._requeue("c2", {"feedback": "start over", "fresh": True})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIs(body["partialKept"], False)
        self.assertTrue(body["resumes"])
        pending = self._pending("c2")
        for key in ("priorPartialDiff", "agenticContinuationNote", "agenticContinuationCount", "isAgenticContinuation"):
            self.assertNotIn(key, pending)
        discarded = [h for h in pending["history"] if h.get("stage") == "requeue-fresh-discarded-partial"]
        self.assertEqual(len(discarded), 1)
        self.assertEqual(discarded[0]["priorPartialDiff"], self.DIFF)
        self.assertTrue(discarded[0].get("at"))

    def test_drop_partial_with_limit_discards_carried_work(self):
        self._write_blocked("d1", continuation=True)
        resp = self._requeue("d1", {"dropPartial": True, "agenticContinuationLimit": 5})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIs(body["requeued"], True)
        self.assertIs(body["partialKept"], False)
        pending = self._pending("d1")
        self.assertNotIn("priorPartialDiff", pending)
        self.assertNotIn("isAgenticContinuation", pending)

    def test_spent_continuation_limit_discards_carried_work(self):
        self._write_blocked("l1", continuation=True)
        resp = self._requeue("l1", {"agenticContinuationLimit": 1})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIs(body["partialKept"], False)
        self.assertNotIn("priorPartialDiff", self._pending("l1"))

    def test_blocked_continuation_resumes_from_the_plan_and_reports_requeued(self):
        self._write_blocked("r1", continuation=True)
        resp = self._requeue("r1", {})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIs(body["requeued"], True)
        self.assertIs(body["partialKept"], True)
        self.assertNotEqual(body["resumes"], "Starts from a clean worktree.")

    def test_feedback_reaches_the_planner_and_no_feedback_is_empty(self):
        from routes import requeue_continuation as rc
        real = rc.plan_blocked_requeue
        self._write_blocked("f1", continuation=True)
        with mock.patch.object(rc, "plan_blocked_requeue", wraps=real) as spy:
            self._requeue("f1", {"feedback": "use the other file"})
        self.assertEqual(spy.call_args.args[1], "use the other file")
        self._write_blocked("f2", continuation=True)
        with mock.patch.object(rc, "plan_blocked_requeue", wraps=real) as spy:
            self._requeue("f2", {})
        self.assertEqual(spy.call_args.args[1], "")

    def test_clean_requeue_from_a_non_blocked_state_reports_requeued(self):
        (self.queue / "needs-clarification").mkdir(parents=True, exist_ok=True)
        task = {"id": "q1", "status": "needs-clarification", "title": "t",
                "history": [{"stage": "exhausted", "at": "2026-01-01T00:00:00+00:00"}],
                "promptContext": {"rawText": "do the thing"}}
        (self.queue / "needs-clarification" / "q1.json").write_text(json.dumps(task))
        resp = self.client.post("/api/task/needs-clarification/q1/requeue", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIs(body["requeued"], True)
        self.assertEqual(body["resumes"], "Starts from a clean worktree.")

    def test_normal_blocked_task_keeps_nothing(self):
        self._write_blocked("n1", continuation=False)
        resp = self._requeue("n1", {})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIs(body["partialKept"], False)
        self.assertTrue(body["resumes"])
        pending = self._pending("n1")
        for key in ("priorPartialDiff", "agenticContinuationNote", "agenticContinuationCount", "isAgenticContinuation"):
            self.assertNotIn(key, pending)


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
            json={"answer": "use option A", "from": "owner-screen"},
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

    # --- Moved deliverables: a 'queue X separately in <repo>' answer is recorded on the task ---

    _REGISTRY = [{"label": "agent-manager", "repoRoot": "/tmp/agent-manager"}]

    def _moved_events(self, data):
        return [h for h in data.get("history") or [] if h.get("stage") == "deliverable-moved"]

    def test_answer_moving_a_deliverable_records_the_follow_up(self):
        self._write_held_task("t1")
        with mock.patch.object(app, "read_project_registry", return_value=self._REGISTRY):
            resp = self.client.post(
                "/api/task/needs-clarification/t1/answer",
                json={"answer": "Build the filter here first.\nqueue the dashboard wiring separately in agent-manager"},
            )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        data = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        events = self._moved_events(data)
        self.assertEqual(len(events), 1)
        self.assertIn("dashboard wiring", events[0]["detail"])
        self.assertIn("agent-manager", events[0]["detail"])
        self.assertIn("not filed: follow-up needed", events[0]["detail"])
        self.assertEqual(resp.get_json()["movedDeliverables"][0]["repo"], "agent-manager")

    def test_unregistered_repo_is_named_as_nobody_filed_it(self):
        self._write_held_task("t1")
        with mock.patch.object(app, "read_project_registry", return_value=self._REGISTRY):
            resp = self.client.post(
                "/api/task/needs-clarification/t1/answer",
                json={"answer": "queue the export job separately in no-such-repo"},
            )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        data = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        events = self._moved_events(data)
        self.assertEqual(len(events), 1)
        self.assertIn("nobody has filed it", events[0]["detail"])

    def test_answer_without_a_move_adds_no_deliverable_event(self):
        self._write_held_task("t1")
        with mock.patch.object(app, "read_project_registry", return_value=self._REGISTRY):
            resp = self.client.post(
                "/api/task/needs-clarification/t1/answer",
                json={"answer": "use option A"},
            )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        data = json.loads((self.queue / "adhoc" / "t1.json").read_text())
        self.assertEqual(self._moved_events(data), [])
        self.assertEqual(resp.get_json()["movedDeliverables"], [])
        self.assertEqual(data["promptContext"]["movedDeliverables"], [])

    def test_find_moved_deliverables_finds_the_move_on_the_second_line_only(self):
        from routes import task as task_routes
        answer = "Use the pure filter module.\nqueue the dashboard wiring separately in agent-manager"
        hits = task_routes.find_moved_deliverables(answer, self._REGISTRY)
        self.assertEqual(hits, [{"what": "the dashboard wiring", "repo": "agent-manager", "resolved": True}])
        none = task_routes.find_moved_deliverables("use option A", self._REGISTRY)
        self.assertEqual(none, [])

    # --- Answer route: success response, blank answer, unknown project, answer text recorded ---

    def test_answer_success_reports_answered_true_and_the_task_id(self):
        self._write_held_task("t1")
        resp = self.client.post(
            "/api/task/needs-clarification/t1/answer",
            json={"answer": "use option A"},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIs(body["answered"], True)
        self.assertEqual(body["id"], "t1")

    def test_blank_answer_leaves_held_task_and_writes_nothing_to_adhoc(self):
        self._write_held_task("t1")
        resp = self.client.post(
            "/api/task/needs-clarification/t1/answer",
            json={"answer": "   "},
        )
        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        self.assertTrue(
            (self.queue / "needs-clarification" / "t1.json").exists(),
            "a rejected answer must leave the held task where it was",
        )
        self.assertEqual(list((self.queue / "adhoc").iterdir()), [])

    def test_blank_answer_400_description_says_answer_is_required(self):
        self._write_held_task("t1")
        resp = self.client.post(
            "/api/task/needs-clarification/t1/answer",
            json={"answer": "   "},
        )
        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn("answer is required", body.get("description", ""))

    def test_unknown_project_leaves_adhoc_empty(self):
        self._write_held_task("t1")
        with mock.patch.object(app, "read_project_registry", return_value=self._REGISTRY):
            resp = self.client.post(
                "/api/task/needs-clarification/t1/answer",
                json={"answer": "use option A", "project": "no-such-project"},
            )
        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        self.assertEqual(list((self.queue / "adhoc").iterdir()), [])

    def test_answer_text_is_recorded_in_the_requeue_record(self):
        self._write_held_task("t1")
        with mock.patch.object(app, "_record_manual_requeue", return_value=None) as rec:
            resp = self.client.post(
                "/api/task/needs-clarification/t1/answer",
                json={"answer": "use option A"},
            )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertEqual(rec.call_count, 1)
        self.assertIn("use option A", rec.call_args.kwargs["reason_hint"])



class RequeueFeatureSlugTest(AnswerClarificationTest):
    """POST /api/task/blocked/<id>/requeue keeps featureSlug on the new pending record (Feature Forge link)."""

    def _blocked(self, task_id, extra=None):
        (self.queue / "blocked").mkdir(parents=True, exist_ok=True)
        (self.queue / "pending").mkdir(parents=True, exist_ok=True)
        task = {
            "id": task_id,
            "domain": "adhoc",
            "source": "manual",
            "status": "blocked",
            "blockedReason": "old",
            "promptContext": {"rawText": "original task text"},
            **(extra or {}),
        }
        (self.queue / "blocked" / f"{task_id}.json").write_text(json.dumps(task))

    def test_blocked_requeue_keeps_feature_slug_on_the_new_pending_record(self):
        self._blocked("t1", {"featureSlug": "my-feature"})
        resp = self.client.post("/api/task/blocked/t1/requeue", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertFalse((self.queue / "blocked" / "t1.json").exists())
        pending = json.loads((self.queue / "pending" / "t1.json").read_text())
        self.assertEqual(pending["featureSlug"], "my-feature")

    def test_blocked_requeue_without_feature_slug_writes_no_featureSlug_key(self):
        self._blocked("t2")
        resp = self.client.post("/api/task/blocked/t2/requeue", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        pending = json.loads((self.queue / "pending" / "t2.json").read_text())
        self.assertNotIn("featureSlug", pending)

    def test_blocked_requeue_keeps_kind_blocks_and_severity_on_the_new_pending_record(self):
        self._blocked("t3", {"kind": "repair", "blocks": ["t9"], "severity": "high"})
        resp = self.client.post("/api/task/blocked/t3/requeue", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        pending = json.loads((self.queue / "pending" / "t3.json").read_text())
        self.assertEqual(pending["kind"], "repair")
        self.assertEqual(pending["blocks"], ["t9"])
        self.assertEqual(pending["severity"], "high")

    def test_blocked_requeue_without_kind_blocks_or_severity_writes_none_of_those_keys(self):
        self._blocked("t4")
        resp = self.client.post("/api/task/blocked/t4/requeue", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        pending = json.loads((self.queue / "pending" / "t4.json").read_text())
        for key in ("kind", "blocks", "severity"):
            self.assertNotIn(key, pending)


class RequeueResumesCardLineTest(unittest.TestCase):
    """Source check: the blocked card shows the requeue response's resumes text as one escaped status line."""

    def setUp(self):
        self.js = (Path(__file__).parent.parent / "static/js/queue-tab.js").read_text(encoding="utf-8")

    def test_requeue_response_resumes_is_kept_only_when_a_non_empty_string(self):
        self.assertIn("typeof requeued.resumes === 'string'", self.js)
        self.assertIn("if (resumes) requeueResumes[id] = resumes;", self.js)

    def test_card_draws_the_resumes_line_as_escaped_text(self):
        self.assertIn("${escapeHtml(requeueResumes[t.id])}", self.js)
        self.assertIn("class=\"requeue-resumes-line\"", self.js)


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


class PendingCriteriaCorrectTest(AnswerClarificationTest):
    """POST /api/task/pending/<id>/correct-criteria -- in-place operator correction.

    Covers the leaf that fixes HUB1280-02's "no route can correct a pending
    task's text" gap: the correction appends a dated block to promptContext.rawText
    (which the lane reads), logs a history row, leaves the record in pending/
    and its retry count alone, and refuses with 409 while a drafting lane holds
    the task.
    """

    def _pending(self, task_id, extra=None):
        task = {
            "id": task_id,
            "status": "pending",
            "history": [],
            "promptContext": {"rawText": "original task text"},
            "retry_count": 2,
            **(extra or {}),
        }
        (self.queue / "pending" / "drafting").mkdir(parents=True, exist_ok=True)
        (self.queue / "pending").mkdir(parents=True, exist_ok=True)
        (self.queue / "adhoc").mkdir(parents=True, exist_ok=True)
        (self.queue / "needs-clarification").mkdir(parents=True, exist_ok=True)
        (self.queue / "pending" / f"{task_id}.json").write_text(json.dumps(task))
        return task

    def _drafting_hold(self, task_id, lane="lane-alpha"):
        """Place a copy of the task in a drafting lane to simulate a hold."""
        drafting_dir = self.queue / "drafting" / lane
        drafting_dir.mkdir(parents=True, exist_ok=True)
        src = (self.queue / "pending" / f"{task_id}.json")
        drafting_dir.joinpath(f"{task_id}.json").write_text(src.read_text())

    def test_amend_appends_block_and_history_and_stays_in_pending(self):
        self._pending("t1")
        resp = self.client.post(
            "/api/task/pending/t1/correct-criteria",
            json={"correction": "use option B instead of A"},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertTrue(body["ok"])
        self.assertTrue(body["corrected"])

        data = json.loads((self.queue / "pending" / "t1.json").read_text())
        self.assertIn(
            "CORRECTED CRITERIA",
            data["promptContext"]["rawText"],
            "the block header must be in the text the lane reads",
        )
        self.assertIn(
            "use option B instead of A",
            data["promptContext"]["rawText"],
            "the operator's correction must be in the block body",
        )
        self.assertIn(
            "original task text",
            data["promptContext"]["rawText"],
            "the original text must be preserved, not replaced",
        )
        stages = [h.get("action") or h.get("stage") for h in data.get("history") or []]
        self.assertIn(
            "corrected_criteria",
            stages,
            "history must record the correction event",
        )
        # Record stayed in pending/ -- the amend must not move it.
        self.assertTrue(
            (self.queue / "pending" / "t1.json").is_file(),
            "the task must remain in pending/",
        )
        self.assertFalse(
            (self.queue / "adhoc" / "t1.json").exists(),
            "the amend must not move the task to adhoc",
        )

    def test_amend_does_not_reset_retry_count(self):
        self._pending("t1", extra={"retry_count": 3})
        resp = self.client.post(
            "/api/task/pending/t1/correct-criteria",
            json={"correction": "fix the retention window"},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        data = json.loads((self.queue / "pending" / "t1.json").read_text())
        self.assertEqual(
            data.get("retry_count"), 3,
            "the amend must not touch the retry counter",
        )

    def test_amend_refuses_when_lane_is_drawing(self):
        self._pending("t1")
        self._drafting_hold("t1", lane="lane-alpha")
        resp = self.client.post(
            "/api/task/pending/t1/correct-criteria",
            json={"correction": "fix it"},
        )
        self.assertEqual(resp.status_code, 409, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertIn(
            "currently being worked on by lane",
            body.get("error", ""),
            "the refusal must name the holding lane",
        )
        # The pending file is untouched on refusal.
        txt = (self.queue / "pending" / "t1.json").read_text()
        self.assertNotIn("CORRECTED CRITERIA", txt)

    def test_prompt_builder_includes_corrected_block(self):
        """The lane reads promptContext.rawText; a corrected task must surface the block."""
        self._pending("t1")
        self.client.post(
            "/api/task/pending/t1/correct-criteria",
            json={"correction": "use option B instead of A"},
        )
        data = json.loads((self.queue / "pending" / "t1.json").read_text())
        raw = data["promptContext"]["rawText"]
        self.assertIn("CORRECTED CRITERIA", raw)
        self.assertIn("use option B instead of A", raw)

    def test_route_refuses_with_empty_correction(self):
        self._pending("t1")
        resp = self.client.post(
            "/api/task/pending/t1/correct-criteria",
            json={"correction": ""},
        )
        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))

    def test_route_returns_404_for_missing_task(self):
        resp = self.client.post(
            "/api/task/pending/does-not-exist/correct-criteria",
            json={"correction": "fix it"},
        )
        self.assertEqual(resp.status_code, 404, resp.get_data(as_text=True))


PARTIAL_DIFF = "--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n"
PARTIAL_KEYS = ("priorPartialDiff", "agenticContinuationNote", "agenticContinuationCount", "isAgenticContinuation")


class PartialWorkRequeueTest(unittest.TestCase):
    """Keep, drop and Files-change behaviour of partial work on a blocked continuation (routes/task.py, routes/task_amend.py)."""

    def setUp(self):
        import os
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.queue = root / "queue"
        for folder in ("blocked", "pending", "adhoc", "done"):
            (self.queue / folder).mkdir(parents=True)
        self._patches = [
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.object(app, "_record_manual_requeue", return_value=None),
            mock.patch.dict(os.environ, {"AGENT_MANAGER_NODES_DIR": str(root / "nodes")}),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _write_blocked(self, task_id, continuation=True):
        task = {
            "id": task_id,
            "status": "blocked",
            "blockedReason": "review rejected",
            "blockedStage": "review",
            "localRejectCount": 2,
            "history": [],
            "promptContext": {"rawText": "task text\nFiles: src/a.js, src/b.js"},
        }
        if continuation:
            task.update({
                "isAgenticContinuation": True,
                "agenticContinuationCount": 1,
                "agenticContinuationNote": "resumed once",
                "priorPartialDiff": PARTIAL_DIFF,
            })
        (self.queue / "blocked" / f"{task_id}.json").write_text(json.dumps(task))

    def _pending(self, task_id):
        return json.loads((self.queue / "pending" / f"{task_id}.json").read_text())

    def _details(self, record):
        return [e.get("detail", "") for e in record.get("history", []) if isinstance(e, dict) and e.get("stage") == "partial-work"]

    def test_requeue_keeps_partial_work_and_says_so(self):
        self._write_blocked("t1")
        resp = self.client.post("/api/task/blocked/t1/requeue", json={"agenticContinuationLimit": 3})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        record = self._pending("t1")
        for key in PARTIAL_KEYS:
            self.assertIn(key, record)
        self.assertIn(f"partial work kept ({len(PARTIAL_DIFF)} characters)", self._details(record))

    def test_requeue_with_drop_partial_true_drops_on_request(self):
        self._write_blocked("t1")
        resp = self.client.post("/api/task/blocked/t1/requeue", json={"dropPartial": True, "agenticContinuationLimit": 3})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        record = self._pending("t1")
        for key in PARTIAL_KEYS:
            self.assertNotIn(key, record)
        self.assertIn("partial work dropped on request", self._details(record))
        self.assertTrue((self.queue / "done" / "_archived_no_action" / "t1.dropped-partial.json").is_file())

    def test_amend_keeps_partial_work_when_files_still_list_the_diff_file(self):
        self._write_blocked("t1")
        resp = self.client.post(
            "/api/task/blocked/t1/amend",
            json={"reason": "tidy wording", "files": ["src/a.js", "src/b.js"], "agenticContinuationLimit": 3},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        record = self._pending("t1")
        for key in PARTIAL_KEYS:
            self.assertIn(key, record)
        self.assertIn(f"partial work kept ({len(PARTIAL_DIFF)} characters)", self._details(record))

    def test_amend_whose_files_omit_a_diff_file_drops_and_names_it(self):
        self._write_blocked("t1")
        resp = self.client.post(
            "/api/task/blocked/t1/amend",
            json={"reason": "narrow scope", "files": ["src/b.js"], "agenticContinuationLimit": 3},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        record = self._pending("t1")
        for key in PARTIAL_KEYS:
            self.assertNotIn(key, record)
        details = self._details(record)
        self.assertTrue(any("src/a.js" in d and d.startswith("partial work dropped") for d in details), details)

    def test_amend_with_unparseable_files_line_keeps_partial_work_and_says_so(self):
        self._write_blocked("t1")
        resp = self.client.post(
            "/api/task/blocked/t1/amend",
            json={"reason": "reword", "rawText": "rewritten text with no Files line", "files": [], "agenticContinuationLimit": 3},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        record = self._pending("t1")
        for key in PARTIAL_KEYS:
            self.assertIn(key, record)
        self.assertTrue(any("could not be parsed" in d for d in self._details(record)), self._details(record))

    def test_blocked_non_continuation_gets_no_partial_work_fields_or_events(self):
        self._write_blocked("t1", continuation=False)
        resp = self.client.post("/api/task/blocked/t1/requeue", json={"agenticContinuationLimit": 3})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        record = self._pending("t1")
        for key in PARTIAL_KEYS:
            self.assertNotIn(key, record)
        self.assertEqual(self._details(record), [])


class AmendBlockedTaskTest(unittest.TestCase):
    """Blocked amend (routes/task_amend.py _apply_amendment): blocker reset, feedback pop, Files rewrite, amended history event."""

    def setUp(self):
        import os
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.queue = root / "queue"
        for folder in ("blocked", "pending", "adhoc", "done"):
            (self.queue / folder).mkdir(parents=True)
        self._patches = [
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.object(app, "_record_manual_requeue", return_value=None),
            mock.patch.dict(os.environ, {"AGENT_MANAGER_NODES_DIR": str(root / "nodes")}),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _write_blocked(self, task_id, promptContext=None, extra=None):
        task = {
            "id": task_id,
            "status": "blocked",
            "blockedReason": "review rejected",
            "blockedStage": "review",
            "localRejectCount": 2,
            "history": [],
            "promptContext": promptContext or {"rawText": "task text\nFiles: src/a.js, src/b.js"},
            **(extra or {}),
        }
        (self.queue / "blocked" / f"{task_id}.json").write_text(json.dumps(task))

    def _amend(self, task_id, body):
        resp = self.client.post(f"/api/task/blocked/{task_id}/amend", json=body)
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        return json.loads((self.queue / "pending" / f"{task_id}.json").read_text())

    def _amended_events(self, record):
        return [h for h in record.get("history", []) if isinstance(h, dict) and h.get("stage") == "amended"]

    def test_apply_amendment_clears_the_blocker_and_the_reject_count(self):
        from routes.task_amend import _apply_amendment
        record = {"blockedReason": "review rejected", "localRejectCount": 2, "promptContext": {"rawText": "task text"}}
        _apply_amendment(record, "new task text", None, "tidy wording", "blocked")
        self.assertIsNone(record.get("blockedReason"), "_apply_amendment must clear blockedReason")
        self.assertEqual(record.get("localRejectCount"), 0, "_apply_amendment must reset localRejectCount to 0")

    def test_apply_amendment_drops_priorRejectionFeedback(self):
        from routes.task_amend import _apply_amendment
        record = {"priorRejectionFeedback": ["old reason"], "promptContext": {"rawText": "task text"}}
        _apply_amendment(record, "new task text", None, "tidy wording", "blocked")
        self.assertNotIn("priorRejectionFeedback", record, "_apply_amendment must drop the stale feedback list")

    def test_amend_drops_priorRejectionFeedback(self):
        self._write_blocked("t1", extra={"priorRejectionFeedback": ["old reason"]})
        record = self._amend("t1", {"reason": "tidy wording", "rawText": "new task text"})
        self.assertNotIn("priorRejectionFeedback", record, "the amend must drop the stale feedback list")

    def test_amend_with_files_replaces_the_files_line(self):
        self._write_blocked("t1")
        record = self._amend("t1", {"reason": "narrow scope", "files": ["src/c.js"]})
        text = record["promptContext"]["rawText"]
        self.assertEqual(text.splitlines()[-1], "Files: src/c.js", "the Files line must be rewritten to the amended list")
        self.assertNotIn("src/a.js", text, "the old Files entries must be gone")
        self.assertEqual(text.splitlines()[0], "task text", "non-Files lines must be preserved")

    def test_amended_history_event_records_from_reason_and_files(self):
        self._write_blocked("t1")
        record = self._amend("t1", {"reason": "narrow scope", "files": ["src/c.js"]})
        events = self._amended_events(record)
        self.assertEqual(len(events), 1, "exactly one amended event must be recorded")
        self.assertEqual(events[0].get("from"), "blocked")
        self.assertEqual(events[0].get("reason"), "narrow scope")
        self.assertEqual(events[0].get("files"), ["src/c.js"])

    def test_amended_history_event_carries_acceptance_when_a_stored_list_is_kept(self):
        self._write_blocked("t1", promptContext={"rawText": "task text", "acceptanceCriteria": ["a criterion"]})
        record = self._amend("t1", {"reason": "reword", "rawText": "reworded text"})
        events = self._amended_events(record)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].get("acceptance"), "acceptance list kept")

    def test_amended_history_event_has_no_acceptance_without_a_stored_list(self):
        self._write_blocked("t1")
        record = self._amend("t1", {"reason": "reword", "rawText": "reworded text"})
        events = self._amended_events(record)
        self.assertEqual(len(events), 1)
        self.assertNotIn("acceptance", events[0], "no acceptance field when no list was stored")


if __name__ == "__main__":
    unittest.main()
