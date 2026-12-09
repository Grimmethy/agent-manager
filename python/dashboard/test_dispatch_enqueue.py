"""FF-11: the dashboard's dispatch-enqueue call sites (dispatch_enqueue.py and its three callers).

- dispatch_enqueue.enqueue_task / enqueue_dependents start `node scripts/dispatch-enqueue.js` with the right arguments, never raise, honour
  AGENT_MANAGER_DISPATCH_ENQUEUE=off.
- requeue, needs-clarification answer and needs-clarification resolve each call enqueue_task for the task they just made claimable, with the
  task's pipeline dir and premium flag; a failing enqueue never fails the route.
- the merge stamp (_record_merge_in_task_file) calls enqueue_dependents for the merged task AFTER mergedAt is on disk; no record, no call.
The script's own behaviour is tested in src/dispatch-enqueue.test.js.

Run: .venv/bin/python -m pytest python/dashboard/test_dispatch_enqueue.py -q
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
import dispatch_enqueue  # noqa: E402
from routes import pipeline_1_more  # noqa: E402


class HelperTest(unittest.TestCase):
    def setUp(self):
        p = mock.patch.dict(os.environ, {}, clear=False)
        p.start()
        self.addCleanup(p.stop)
        os.environ.pop("AGENT_MANAGER_DISPATCH_ENQUEUE", None)
        self.calls = []

    def popen(self, argv, **kw):
        self.calls.append((argv, kw))

    def test_the_script_exists_where_the_helper_points(self):
        self.assertTrue(dispatch_enqueue.SCRIPT.is_file(), dispatch_enqueue.SCRIPT)

    def test_enqueue_task_starts_the_script_with_task_pipeline_and_event_in_the_background(self):
        self.assertTrue(dispatch_enqueue.enqueue_task("T1", "/p/pipe", premium=False, event="requeue", popen=self.popen))
        argv, kw = self.calls[0]
        self.assertEqual(argv, ["node", str(dispatch_enqueue.SCRIPT), "T1", "/p/pipe", "--event", "requeue"])
        self.assertTrue(kw["start_new_session"])
        self.assertEqual(kw["stdout"], dispatch_enqueue.subprocess.DEVNULL)

    def test_premium_adds_the_flag(self):
        dispatch_enqueue.enqueue_task("T1", "/p/pipe", premium=True, event="requeue", popen=self.popen)
        self.assertEqual(self.calls[0][0][-1], "--premium")

    def test_enqueue_dependents_names_the_merged_task(self):
        self.assertTrue(dispatch_enqueue.enqueue_dependents("M1", "/p/pipe", popen=self.popen))
        self.assertEqual(self.calls[0][0][2:], ["--dependents-of", "M1", "/p/pipe"])

    def test_a_failure_to_start_node_is_logged_not_raised(self):
        def boom(*a, **k):
            raise OSError("no node")
        with self.assertLogs(dispatch_enqueue.logger, level="WARNING"):
            self.assertFalse(dispatch_enqueue.enqueue_task("T1", "/p/pipe", popen=boom))

    def test_the_off_switch_starts_nothing(self):
        os.environ["AGENT_MANAGER_DISPATCH_ENQUEUE"] = "off"
        self.assertFalse(dispatch_enqueue.enqueue_task("T1", "/p/pipe", popen=self.popen))
        self.assertFalse(dispatch_enqueue.enqueue_dependents("M1", "/p/pipe", popen=self.popen))
        self.assertEqual(self.calls, [])


class RouteCallSitesTest(unittest.TestCase):
    def setUp(self):
        self.pipeline = Path(tempfile.mkdtemp()) / "pipeline"
        self.q = self.pipeline / "queue"
        for d in ("blocked", "pending", "needs-clarification", "adhoc"):
            (self.q / d).mkdir(parents=True, exist_ok=True)
        for p in (
            mock.patch.object(app, "get_active_repo_root", return_value=None),
            mock.patch.object(app, "get_pipeline_dir", return_value=self.pipeline),
            mock.patch.object(app, "queue_dir", return_value=self.q),
            mock.patch.object(app, "_record_manual_requeue"),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.enqueue = mock.patch.object(dispatch_enqueue, "enqueue_task", return_value=True).start()
        self.addCleanup(mock.patch.stopall)
        self.client = app.app.test_client()

    def put(self, folder, task_id, **extra):
        (self.q / folder / f"{task_id}.json").write_text(json.dumps({
            "id": task_id, "title": "T", "domain": "adhoc", "source": "manual", "history": [{"stage": "created", "at": "1"}],
            "promptContext": {"rawText": "ask"}, **extra,
        }))

    def test_requeue_enqueues_the_task_with_its_pipeline_dir(self):
        self.put("blocked", "t-req", premiumPriority=True)
        r = self.client.post("/api/task/blocked/t-req/requeue")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.enqueue.assert_called_once_with("t-req", self.pipeline, premium=True, event="requeue")

    def test_a_needs_clarification_answer_enqueues_the_task(self):
        self.put("needs-clarification", "t-ans", needsClarification={"reason": "design-decision"})
        r = self.client.post("/api/task/needs-clarification/t-ans/answer", json={"answer": "go with B"})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.enqueue.assert_called_once_with("t-ans", self.pipeline, premium=False, event="needs-clarification answered")

    def test_a_needs_clarification_resolve_enqueues_the_task(self):
        self.put("needs-clarification", "t-res", needsClarification={"reason": "ambiguous"})
        r = self.client.post("/api/task/needs-clarification/t-res/resolve", json={"paths": []})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.enqueue.assert_called_once_with("t-res", self.pipeline, premium=False, event="needs-clarification resolved")

    def test_a_failing_enqueue_never_fails_the_route(self):
        self.enqueue.side_effect = RuntimeError("node exploded")
        self.put("blocked", "t-fail")
        r = self.client.post("/api/task/blocked/t-fail/requeue")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue((self.q / "pending" / "t-fail.json").is_file())


class MergeStampCallSiteTest(unittest.TestCase):
    def setUp(self):
        self.pipeline = Path(tempfile.mkdtemp()) / "pipeline"
        self.q = self.pipeline / "queue"
        (self.q / "done").mkdir(parents=True, exist_ok=True)
        self.seen = []

        def fake(task_id, pipeline_dir):
            rec = json.loads((self.q / "done" / f"{task_id}.json").read_text())
            self.seen.append((task_id, Path(pipeline_dir), rec.get("mergedAt")))
            return True
        p = mock.patch.object(dispatch_enqueue, "enqueue_dependents", side_effect=fake)
        p.start()
        self.addCleanup(p.stop)
        e = mock.patch.object(pipeline_1_more, "_emit_branch_merged")
        e.start()
        self.addCleanup(e.stop)

    def test_the_merge_stamp_releases_dependents_after_merged_at_is_written(self):
        (self.q / "done" / "m-1.json").write_text(json.dumps({"id": "m-1", "history": []}))
        pipeline_1_more._record_merge_in_task_file("agent/m-1", "master", qdir=self.q)
        self.assertEqual(len(self.seen), 1)
        task_id, pipeline_dir, merged_at = self.seen[0]
        self.assertEqual(task_id, "m-1")
        self.assertEqual(pipeline_dir, Path(os.path.abspath(str(self.q))).parent)
        self.assertTrue(merged_at, "mergedAt must already be on disk when dependents are released")

    def test_no_record_means_no_release_call(self):
        pipeline_1_more._record_merge_in_task_file("agent/missing", "master", qdir=self.q)
        self.assertEqual(self.seen, [])

    def test_a_failing_release_never_fails_the_merge_stamp(self):
        dispatch_enqueue.enqueue_dependents.side_effect = RuntimeError("boom")
        (self.q / "done" / "m-2.json").write_text(json.dumps({"id": "m-2", "history": []}))
        pipeline_1_more._record_merge_in_task_file("agent/m-2", "master", qdir=self.q)
        self.assertEqual(json.loads((self.q / "done" / "m-2.json").read_text())["terminalDisposition"], "merged")


if __name__ == "__main__":
    unittest.main()
