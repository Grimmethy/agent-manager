"""Route tests for the acceptance-criteria override on the answer and blocked-requeue routes.

These call app.app.test_client(), so the real routes in routes/task.py run. Same
ENV_FILE_PATH-override setUp as test_requeue_feedback.py. Run:
  cd python/dashboard && .venv/bin/python -m unittest test_acceptance_override -v
"""
import glob
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

OLD = ["old criterion one", "old criterion two", "old criterion three"]
NEW = ["new criterion A", "new criterion B"]
REASON = "split piece cause was in another repo"


class AcceptanceOverrideRouteTest(unittest.TestCase):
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
            f"AGENT_MANAGER_PIPELINE_DIR={self.pipeline_dir}\n", encoding="utf-8")
        self.client = app.app.test_client()
        for state in ("blocked", "needs-clarification", "pending", "done"):
            (self.pipeline_dir / "queue" / state).mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        app.ENV_FILE_PATH = self._orig_env_path
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self._tmp.cleanup()

    def _write_task(self, state, task_id, criteria):
        data = {
            "id": task_id,
            "status": state,
            "source": "manual",
            "promptContext": {"rawText": "split piece", "acceptanceCriteria": list(criteria)},
            "history": [],
        }
        if state == "needs-clarification":
            data["needsClarification"] = {"reason": "design-decision"}
        if state == "blocked":
            data["blockedReason"] = "criterion-not-checked"
        p = self.pipeline_dir / "queue" / state / f"{task_id}.json"
        p.write_text(json.dumps(data), encoding="utf-8")
        return p

    def _find(self, task_id):
        matches = glob.glob(str(self.pipeline_dir / "queue" / "**" / f"{task_id}.json"), recursive=True)
        self.assertEqual(len(matches), 1, f"expected one record for {task_id}, got {matches}")
        return Path(matches[0])

    def _answer(self, task_id, body):
        return self.client.post(
            f"/api/task/needs-clarification/{task_id}/answer",
            data=json.dumps(body), content_type="application/json")

    def _requeue(self, task_id, body):
        return self.client.post(
            f"/api/task/blocked/{task_id}/requeue",
            data=json.dumps(body), content_type="application/json")

    def _assert_replaced(self, rec):
        pc = rec["promptContext"]
        self.assertEqual(pc["acceptanceCriteria"], NEW)
        replaced = rec["acceptanceCriteriaReplaced"]
        self.assertEqual(len(replaced), 1)
        self.assertEqual(replaced[0]["previous"], OLD)
        self.assertEqual(replaced[0]["by"], "operator terminal")
        self.assertEqual(replaced[0]["why"], REASON)
        self.assertTrue(replaced[0]["at"])
        lines = [h for h in rec["history"] if h.get("stage") == "acceptance-replaced"]
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0]["at"])
        self.assertIn(REASON, lines[0]["detail"])

    # --- amend route ---

    def _amend(self, state, task_id, body):
        return self.client.post(
            f"/api/task/{state}/{task_id}/amend",
            data=json.dumps(body), content_type="application/json")

    def test_amend_blocked_missing_reason_400_file_identical(self):
        p = self._write_task("blocked", "t-am-b1", OLD)
        before = p.read_bytes()
        r = self._amend("blocked", "t-am-b1", {"rawText": "split piece", "acceptanceCriteria": NEW})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(p.read_bytes(), before)

    def test_amend_blocked_null_list_400_file_identical(self):
        p = self._write_task("blocked", "t-am-b2", OLD)
        before = p.read_bytes()
        r = self._amend("blocked", "t-am-b2", {"rawText": "split piece", "reason": REASON, "acceptanceCriteria": None})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(p.read_bytes(), before)

    def _amend(self, state, task_id, body):
        return self.client.post(
            f"/api/task/{state}/{task_id}/amend",
            data=json.dumps(body), content_type="application/json")

    def test_amend_blocked_list_replaces_once(self):
        self._write_task("blocked", "ab-ok", OLD)
        r = self._amend("blocked", "ab-ok", {"rawText": "new text", "reason": REASON, "acceptanceCriteria": NEW})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("ab-ok").read_text(encoding="utf-8"))
        self.assertEqual(rec["promptContext"]["acceptanceCriteria"], NEW)
        self.assertEqual(len(rec["acceptanceCriteriaReplaced"]), 1)
        self.assertEqual(rec["acceptanceCriteriaReplaced"][0]["previous"], OLD)

    def test_amend_refused_by_the_requeue_leaves_the_file_byte_identical(self):
        for state, extra, body, status in (
            ("blocked", {"circuitBreaker": True}, {"acceptanceCriteria": NEW}, 409),
            ("blocked", {"circuitBreaker": True}, {}, 409),
            ("needs-clarification", {}, {"acceptanceCriteria": NEW}, 400),
            ("needs-clarification", {}, {}, 400),
        ):
            with self.subTest(state=state, body=body):
                p = self._write_task(state, "ab-no", OLD)
                p.write_text(json.dumps({**json.loads(p.read_text(encoding="utf-8")), **extra}), encoding="utf-8")
                before = p.read_bytes()
                r = self._amend(state, "ab-no", {"rawText": "new text", "reason": REASON, **body})
                self.assertEqual(r.status_code, status, r.get_data(as_text=True))
                self.assertEqual(self._find("ab-no"), p)
                self.assertEqual(p.read_bytes(), before)
                p.unlink()

    def test_amend_pending_list_replaces(self):
        p = self._write_task("pending", "t-am-p1", OLD)
        r = self._amend("pending", "t-am-p1", {"rawText": "split piece", "reason": REASON,
                                               "acceptanceCriteria": NEW, "operator": "operator terminal"})
        self.assertEqual(r.status_code, 200)
        self._assert_replaced(json.loads(p.read_text(encoding="utf-8")))

    def test_amend_text_only_with_stored_list_reports_kept(self):
        p = self._write_task("blocked", "t-kept-1", OLD)
        r = self._amend("blocked", "t-kept-1", {"rawText": "new text", "reason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        body = r.get_json()
        self.assertEqual(body["acceptanceKept"], OLD)
        self.assertIn("still decides", body["acceptanceKeptNote"])
        rec = json.loads(self._find("t-kept-1").read_text(encoding="utf-8"))
        self.assertEqual(rec["promptContext"]["acceptanceCriteria"], OLD)
        self.assertEqual(rec["promptContext"]["rawText"], "new text")
        self.assertIn("acceptance list kept", [h.get("acceptance") for h in rec["history"]])

    def test_amend_text_with_new_list_reports_replaced_not_kept(self):
        self._write_task("blocked", "t-repl-1", OLD)
        r = self._amend("blocked", "t-repl-1", {"rawText": "new text", "reason": REASON, "acceptanceCriteria": NEW})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertNotIn("acceptanceKept", r.get_json())
        rec = json.loads(self._find("t-repl-1").read_text(encoding="utf-8"))
        self.assertEqual(rec["promptContext"]["acceptanceCriteria"], NEW)
        accs = [h.get("acceptance") for h in rec["history"]]
        self.assertIn("acceptance list replaced", accs)
        self.assertNotIn("acceptance list kept", accs)

    def test_amend_text_only_without_stored_list_unchanged(self):
        self._write_task("blocked", "t-none-1", [])
        r = self._amend("blocked", "t-none-1", {"rawText": "new text", "reason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertNotIn("acceptanceKept", r.get_json())
        rec = json.loads(self._find("t-none-1").read_text(encoding="utf-8"))
        accs = [h.get("acceptance") for h in rec["history"]]
        self.assertNotIn("acceptance list kept", accs)
        self.assertNotIn("acceptance list replaced", accs)

    # --- answer route ---

    def test_answer_replaces_list_and_keeps_old(self):
        self._write_task("needs-clarification", "t-ans-1", OLD)
        r = self._answer("t-ans-1", {"answer": "pick A", "acceptanceCriteria": NEW,
                                     "acceptanceReason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self._assert_replaced(json.loads(self._find("t-ans-1").read_text()))

    def test_answer_bad_input_400_and_file_byte_identical(self):
        p = self._write_task("needs-clarification", "t-ans-2", OLD)
        before = p.read_bytes()
        bad = [
            {"acceptanceCriteria": [], "acceptanceReason": REASON},
            {"acceptanceCriteria": ["ok", 5], "acceptanceReason": REASON},
            {"acceptanceCriteria": NEW},
        ]
        for body in bad:
            with self.subTest(body=body):
                r = self._answer("t-ans-2", dict(body, answer="pick A"))
                self.assertEqual(r.status_code, 400)
                self.assertEqual(p.read_bytes(), before)

    def test_answer_without_field_leaves_list_as_before(self):
        self._write_task("needs-clarification", "t-ans-3", OLD)
        r = self._answer("t-ans-3", {"answer": "pick A"})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("t-ans-3").read_text())
        self.assertEqual(rec["promptContext"]["acceptanceCriteria"], OLD)
        self.assertNotIn("acceptanceCriteriaReplaced", rec)

    # --- blocked requeue route ---

    def test_requeue_replaces_list_and_keeps_old(self):
        self._write_task("blocked", "t-req-1", OLD)
        r = self._requeue("t-req-1", {"acceptanceCriteria": NEW, "acceptanceReason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self._assert_replaced(json.loads(self._find("t-req-1").read_text()))

    def test_requeue_bad_input_400_and_file_byte_identical(self):
        p = self._write_task("blocked", "t-req-2", OLD)
        before = p.read_bytes()
        bad = [
            {"acceptanceCriteria": [], "acceptanceReason": REASON},
            {"acceptanceCriteria": ["ok", 5], "acceptanceReason": REASON},
            {"acceptanceCriteria": NEW},
        ]
        for body in bad:
            with self.subTest(body=body):
                r = self._requeue("t-req-2", body)
                self.assertEqual(r.status_code, 400)
                self.assertEqual(p.read_bytes(), before)

    def test_requeue_without_field_leaves_list_as_before(self):
        self._write_task("blocked", "t-req-3", OLD)
        r = self._requeue("t-req-3", {})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("t-req-3").read_text())
        self.assertEqual(rec["promptContext"]["acceptanceCriteria"], OLD)
        self.assertNotIn("acceptanceCriteriaReplaced", rec)

    # --- limits (8 lines, 240 characters) on both routes ---

    def test_limits_400_and_file_byte_identical(self):
        for route, tid, call in (
            ("answer", "t-lim-a", self._answer),
            ("requeue", "t-lim-r", self._requeue),
        ):
            state = "needs-clarification" if route == "answer" else "blocked"
            p = self._write_task(state, tid, OLD)
            before = p.read_bytes()
            bad = [
                [f"line {i}" for i in range(9)],
                ["x" * 241],
            ]
            for criteria in bad:
                with self.subTest(route=route, n=len(criteria)):
                    r = call(tid, {"answer": "pick A", "acceptanceCriteria": criteria,
                                   "acceptanceReason": REASON})
                    self.assertEqual(r.status_code, 400)
                    self.assertEqual(p.read_bytes(), before)

    def test_null_prompt_context_and_string_old_list(self):
        p = self._write_task("blocked", "t-null", OLD)
        data = json.loads(p.read_text())
        data["promptContext"] = None
        p.write_text(json.dumps(data), encoding="utf-8")
        r = self._requeue("t-null", {"acceptanceCriteria": NEW, "acceptanceReason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("t-null").read_text())
        self.assertEqual(rec["promptContext"]["acceptanceCriteria"], NEW)
        self.assertEqual(rec["acceptanceCriteriaReplaced"][0]["previous"], [])

        p2 = self._write_task("blocked", "t-str", OLD)
        data = json.loads(p2.read_text())
        data["promptContext"]["acceptanceCriteria"] = "one whole string"
        p2.write_text(json.dumps(data), encoding="utf-8")
        r = self._requeue("t-str", {"acceptanceCriteria": NEW, "acceptanceReason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("t-str").read_text())
        self.assertEqual(rec["acceptanceCriteriaReplaced"][0]["previous"], ["one whole string"])


    # --- amend: Files line, reset of blocked state, history event ---

    def test_amend_files_replaces_the_single_files_line(self):
        p = self._write_task("blocked", "t-files-1", OLD)
        data = json.loads(p.read_text(encoding="utf-8"))
        data["promptContext"]["rawText"] = "split piece\nFiles: old/a.py, old/b.py"
        p.write_text(json.dumps(data), encoding="utf-8")
        r = self._amend("blocked", "t-files-1", {"reason": REASON, "files": ["new/c.py", "new/d.py"]})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        text = json.loads(self._find("t-files-1").read_text(encoding="utf-8"))["promptContext"]["rawText"]
        file_lines = [ln for ln in text.splitlines() if ln.lstrip().lower().startswith("files:")]
        self.assertEqual(file_lines, ["Files: new/c.py, new/d.py"])
        self.assertNotIn("old/a.py", text)

    def test_amend_blocked_clears_blocked_reason_feedback_and_reject_count(self):
        p = self._write_task("blocked", "t-reset-1", OLD)
        data = json.loads(p.read_text(encoding="utf-8"))
        data["priorRejectionFeedback"] = "reviewer said no"
        data["localRejectCount"] = 3
        p.write_text(json.dumps(data), encoding="utf-8")
        r = self._amend("blocked", "t-reset-1", {"rawText": "new text", "reason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("t-reset-1").read_text(encoding="utf-8"))
        self.assertIsNone(rec.get("blockedReason"))
        self.assertNotIn("priorRejectionFeedback", rec)
        self.assertEqual(rec.get("localRejectCount", 0), 0)

    def test_amend_pending_clears_blocked_reason_feedback_and_reject_count(self):
        p = self._write_task("pending", "t-reset-p", OLD)
        data = json.loads(p.read_text(encoding="utf-8"))
        data["blockedReason"] = "criterion-not-checked"
        data["priorRejectionFeedback"] = "reviewer said no"
        data["localRejectCount"] = 3
        p.write_text(json.dumps(data), encoding="utf-8")
        r = self._amend("pending", "t-reset-p", {"rawText": "new text", "reason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("t-reset-p").read_text(encoding="utf-8"))
        self.assertIsNone(rec.get("blockedReason"))
        self.assertNotIn("priorRejectionFeedback", rec)
        self.assertEqual(rec.get("localRejectCount", 0), 0)

    def test_amend_history_event_carries_reason_source_and_files(self):
        self._write_task("blocked", "t-hist-1", OLD)
        r = self._amend("blocked", "t-hist-1", {"rawText": "new text", "reason": REASON, "files": ["x/y.py"]})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("t-hist-1").read_text(encoding="utf-8"))
        events = [h for h in rec["history"] if h.get("stage") == "amended"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["reason"], REASON)
        self.assertEqual(events[0]["from"], "blocked")
        self.assertEqual(events[0]["files"], ["x/y.py"])
        self.assertTrue(events[0]["at"])

    def test_amend_history_files_is_none_when_no_files_given(self):
        self._write_task("blocked", "t-hist-2", OLD)
        r = self._amend("blocked", "t-hist-2", {"rawText": "new text", "reason": REASON})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rec = json.loads(self._find("t-hist-2").read_text(encoding="utf-8"))
        events = [h for h in rec["history"] if h.get("stage") == "amended"]
        self.assertEqual(len(events), 1)
        self.assertIsNone(events[0]["files"])

    # --- pending criteria correction ---

    def test_correct_criteria_refused_while_a_lane_holds_the_task(self):
        p = self._write_task("pending", "t-cc-1", OLD)
        hold = self.pipeline_dir / "queue" / "drafting" / "lane-alpha"
        hold.mkdir(parents=True, exist_ok=True)
        (hold / "t-cc-1.json").write_text("{}", encoding="utf-8")
        before = p.read_bytes()
        r = self.client.post("/api/task/pending/t-cc-1/correct-criteria",
                             data=json.dumps({"correction": "use option B"}), content_type="application/json")
        self.assertEqual(r.status_code, 409, r.get_data(as_text=True))
        self.assertEqual(p.read_bytes(), before)
        rec = json.loads(p.read_text(encoding="utf-8"))
        self.assertEqual(rec["promptContext"]["acceptanceCriteria"], OLD)


if __name__ == "__main__":
    unittest.main()
