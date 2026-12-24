"""FF-46: the stalled-case view. Runs the real question CLI over a temp pipeline folder. No model is called."""
import json
import os
import pathlib
import subprocess
import tempfile
import unittest
from datetime import datetime, timezone

REPO = pathlib.Path(__file__).resolve().parents[2]
TEMPLATE = REPO / "python" / "dashboard" / "templates" / "questions.html"
NOW = datetime.now(timezone.utc).isoformat()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")


def write_task(pipeline, folder, task_id, status, extra=None):
    record = {"id": task_id, "title": task_id, "status": status, **(extra or {})}
    write_json(pipeline / "queue" / folder / f"{task_id}.json", record)


def write_question(pipeline, question_id, stalled, answer=None, usage_log=None):
    record = {
        "id": question_id,
        "domain": "role_question",
        "source": "role_question",
        "title": f"stalled {question_id}",
        "promptContext": {"rawText": "stalled"},
        "status": "answered" if answer else "waiting",
        "question": {
            "fromRole": "dev-manager",
            "chatId": "",
            "holder": "dev-manager",
            "state": "answered" if answer else "waiting",
            "filedAt": NOW,
            "since": NOW,
            "passes": [],
            "answer": answer,
            "stalledTask": stalled,
            "usageLog": usage_log or [],
        },
    }
    write_json(pipeline / "queue" / "done" / f"{question_id}.json", record)


def stalled_on(pipeline, task_id="HUB1", stage="pending"):
    return {"id": task_id, "project": str(pipeline), "stage": stage, "reason": "refused", "critical": True}


def acted(text="set the status"):
    body = {"action": "set-status", "text": text, "reason": "the task is stuck", "evidence": "task file line 4"}
    return {"text": json.dumps(body), "by": "dev-manager", "at": NOW}


def read_cases(pipeline):
    env = dict(os.environ, AGENT_MANAGER_PIPELINE_DIR=str(pipeline))
    out = subprocess.run(["node", "src/question.js", "cases"], cwd=REPO, env=env,
                         capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        raise AssertionError(out.stderr)
    return json.loads(out.stdout)


class OutcomeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pipe = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def outcome_for(self, folder, status, extra=None, answered=True):
        if folder is not None:
            write_task(self.pipe, folder, "HUB1", status, extra)
        write_question(self.pipe, "question-a", stalled_on(self.pipe), answer=acted() if answered else None)
        cases = read_cases(self.pipe)
        self.assertEqual(len(cases), 1)
        return cases[0]["outcome"]

    def test_merged(self):
        self.assertEqual(self.outcome_for("done", "done", extra={"mergedAt": NOW}), "merged")

    def test_drafting_lane_is_moved(self):
        self.assertEqual(self.outcome_for("drafting/worker-1", "drafting"), "moved")

    def test_blocked_without_answer_is_no_outcome_yet(self):
        self.assertEqual(self.outcome_for("blocked", "blocked", answered=False), "no outcome yet")

    def test_same_named_worklog_is_never_read(self):
        write_task(self.pipe, "worklogs", "HUB1", "done", {"mergedAt": NOW})
        self.assertEqual(self.outcome_for("pending", "pending"), "no outcome yet")

    def test_stalled_again(self):
        self.assertEqual(self.outcome_for("blocked", "blocked"), "stalled again")

    def test_moved(self):
        self.assertEqual(self.outcome_for("done", "pending-merge"), "moved")

    def test_no_outcome_yet(self):
        self.assertEqual(self.outcome_for("pending", "pending"), "no outcome yet")

    def test_record_not_found(self):
        self.assertEqual(self.outcome_for(None, None), "task record not found")

    def test_record_unreadable(self):
        (self.pipe / "queue" / "done").mkdir(parents=True, exist_ok=True)
        (self.pipe / "queue" / "done" / "HUB1.json").write_text("{not json", encoding="utf-8")
        self.assertEqual(self.outcome_for(None, None), "task record unreadable")


class CasesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pipe = pathlib.Path(self.tmp.name)
        write_task(self.pipe, "done", "HUB1", "merged")

    def tearDown(self):
        self.tmp.cleanup()

    def test_answered_acted_case_is_in_cases_and_not_in_open_list(self):
        write_question(self.pipe, "question-a", stalled_on(self.pipe), answer=acted(),
                       usage_log=[{"at": NOW, "by": "dev-manager", "model": "sonnet",
                                   "usage": {"input_tokens": 10, "output_tokens": 5}}])
        cases = read_cases(self.pipe)
        self.assertEqual([c["id"] for c in cases], ["question-a"])
        self.assertEqual(cases[0]["action"]["action"], "set-status")
        self.assertEqual(cases[0]["action"]["evidence"], "task file line 4")
        self.assertEqual(cases[0]["usageLog"][0]["usage"], {"input_tokens": 10, "output_tokens": 5})

    def test_usage_absent_stays_absent_not_zero(self):
        write_question(self.pipe, "question-b", stalled_on(self.pipe), answer=acted(),
                       usage_log=[{"at": NOW, "by": "dev-manager", "model": "sonnet"}])
        entry = read_cases(self.pipe)[0]["usageLog"][0]
        self.assertNotIn("usage", entry)

    def test_unparsed_action_is_shown_raw(self):
        write_question(self.pipe, "question-c", stalled_on(self.pipe),
                       answer={"text": "not json at all", "by": "dev-manager", "at": NOW})
        action = read_cases(self.pipe)[0]["action"]
        self.assertTrue(action["unparsed"])
        self.assertEqual(action["raw"], "not json at all")


class TemplateTest(unittest.TestCase):
    def test_missing_usage_is_not_recorded_and_the_daily_total_is_shown(self):
        text = TEMPLATE.read_text(encoding="utf-8")
        self.assertIn("not recorded", text)
        self.assertIn("tokens recorded", text)


class PageLayoutTest(unittest.TestCase):
    def setUp(self):
        self.text = TEMPLATE.read_text(encoding="utf-8")

    def test_waiting_list_comes_before_the_cases(self):
        self.assertLess(self.text.index('id="list"'), self.text.index('id="cases"'))

    def test_cases_are_a_closed_details_with_one_details_per_case(self):
        start = self.text.index('<details id="cases"')
        tag = self.text[start:self.text.index(">", start)]
        self.assertNotIn(" open", tag)
        self.assertLess(self.text.index("sorted.forEach"), self.text.index("var d = el('details');"))
        self.assertLess(self.text.index("sorted.forEach"), self.text.index("d.setAttribute('data-case-id'"))

    def test_not_merged_cases_sort_before_merged_ones(self):
        self.assertIn("outcome !== 'merged'", self.text)
        self.assertLess(self.text.index("outcome !== 'merged'"), self.text.index("createdOf(a.id)"))


if __name__ == "__main__":
    unittest.main()
