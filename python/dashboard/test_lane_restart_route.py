"""POST /api/instances/<id>/restart (HUB1316, 2026-12-08): the Workers tab Restart button. It runs the real scripts/restart-lane.sh against a temp
instances dir and a stand-in lane process (a file named local-worker.sh run as `bash <dir>/local-worker.sh <lane>`), so the test proves the marker is
written and only that process is signalled. The pipeline start/stop/restart helpers fail the test if they are called.

Run: .venv/bin/python -m unittest test_lane_restart_route -v   (from python/dashboard)
"""
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


def _never_called(name):
    def fail(*args, **kwargs):
        raise AssertionError(f"{name} must not be called by the lane restart route")
    return fail


def _wait(fn, seconds=5.0):
    end = time.time() + seconds
    while time.time() < end:
        if fn():
            return True
        time.sleep(0.05)
    return fn()


class LaneRestartRouteTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.inst = self.root / "instances"
        self.inst.mkdir()
        self.procs = []
        self._patches = [
            mock.patch.object(app, "instances_dir", return_value=self.inst),
            mock.patch.object(app, "worker_lane_ids", return_value=["worker-zz", "worker-3090"]),
            mock.patch.object(app, "_restart_pipeline", _never_called("_restart_pipeline")),
            mock.patch.object(app, "_stop_pipeline", _never_called("_stop_pipeline")),
            mock.patch.object(app, "_start_pipeline", _never_called("_start_pipeline")),
            mock.patch.dict(os.environ, {"AGENT_MANAGER_PID_DIR": str(self.root / "pids")}),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        for proc in self.procs:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        self._tmp.cleanup()

    def _fake_lane(self, lane):
        script = self.root / "local-worker.sh"
        script.write_text(f"trap 'echo term > \"{self.root}/got-term\"; exit 0' TERM\nwhile true; do sleep 0.1; done\n")
        proc = subprocess.Popen(["bash", str(script), lane])
        self.procs.append(proc)
        self.assertTrue(_wait(lambda: lane in Path(f"/proc/{proc.pid}/cmdline").read_text(errors="replace")))
        return proc

    def test_restart_marks_and_signals_the_lane_and_reports_its_old_pid(self):
        proc = self._fake_lane("worker-zz")
        (self.inst / "worker-zz.json").write_text(json.dumps({"instanceId": "worker-zz", "daemonPid": proc.pid, "status": "idle"}))
        resp = self.client.post("/api/instances/worker-zz/restart", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["pid"], proc.pid)
        self.assertIn("next tick", body["note"])
        self.assertTrue((self.inst / "worker-zz.restart").exists())
        self.assertTrue(_wait(lambda: (self.root / "got-term").exists()))
        proc.wait(timeout=5)

    def test_unknown_or_non_worker_lane_is_404_and_nothing_runs(self):
        for lane in ("worker-nope", "reviewer"):
            resp = self.client.post(f"/api/instances/{lane}/restart", json={})
            self.assertEqual(resp.status_code, 404, lane)
        self.assertEqual(list(self.inst.glob("*.restart")), [])

    def test_a_pid_that_is_not_the_lane_is_refused_with_409(self):
        other = subprocess.Popen(["sleep", "30"])
        self.procs.append(other)
        (self.inst / "worker-3090.json").write_text(json.dumps({"instanceId": "worker-3090", "daemonPid": other.pid}))
        resp = self.client.post("/api/instances/worker-3090/restart", json={})
        self.assertEqual(resp.status_code, 409)
        self.assertFalse(resp.get_json()["ok"])
        self.assertIsNone(other.poll())
        self.assertFalse((self.inst / "worker-3090.restart").exists())


class ReviewerRestartAfterMergeTest(unittest.TestCase):
    """A merge that changes a file the reviewer loads names 'reviewer' in restartNeeded; an unrelated merge does not."""
    BRANCH = "agent/zz-reviewer-restart-test"

    def setUp(self):
        import routes.pipeline_1_more as pm
        self.pm = pm
        self._tmp = TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.changed = ""
        self.git_error = None
        self._patches = [
            mock.patch.object(app, "get_active_repo_root", return_value=str(self.root)),
            mock.patch("branch_projects.resolve_scope", return_value=None),
            mock.patch.object(app, "_read_plugins_manifest", return_value=[]),
            mock.patch.object(app, "_run_git", side_effect=self._fake_git),
            mock.patch.object(pm, "_validate_and_authorize_merge", side_effect=self._fake_context),
            mock.patch.object(pm, "_execute_git_merge", return_value=None),
            mock.patch.object(pm, "_apply_post_merge_side_effects", return_value={"synced": True}),
            mock.patch.object(pm, "_record_merge_in_task_file", return_value=None),
            mock.patch.object(pm, "_record_merge_in_task_log", return_value=None),
            # The main-push gate (main_push_rules.py) is covered by test_main_push_gate.py; this test is about restart naming, so it takes the
            # documented, explicit bypass rather than fabricating a READY verdict record.
            mock.patch.dict(os.environ, {"AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH": "true"}),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _fake_git(self, args, cwd, timeout=30):
        if self.git_error is not None:
            raise self.git_error
        return self.changed

    def _fake_context(self, *args, **kwargs):
        return {"match": {"branch": self.BRANCH, "title": "t"}, "main_branch": "main", "repo_root": self.root,
                "scope": None, "fetchedAt": time.time(), "skippedWaivedPieces": []}

    def _merge(self, changed):
        self.changed = changed
        resp = self.client.post(f"/api/git/branches/{self.BRANCH}/merge", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        return resp.get_json()

    def test_changed_shared_reviewer_script_names_the_reviewer(self):
        body = self._merge("scripts/agent-manager-common.sh\n")
        self.assertTrue(body["succeeded"])
        self.assertIn("reviewer", body["restartNeeded"])
        self.assertNotIn("reviewer", body["restartAvailable"])

    def test_unrelated_change_does_not_name_the_reviewer(self):
        body = self._merge("README.md\nscripts/local-worker.sh\n")
        self.assertTrue(body["succeeded"])
        self.assertNotIn("reviewer", body["restartNeeded"])

    def test_unreadable_changed_paths_still_answers_the_merge(self):
        self.git_error = RuntimeError("diff failed")
        body = self._merge("")
        self.assertTrue(body["succeeded"])
        self.assertNotIn("reviewer", body["restartNeeded"])


if __name__ == "__main__":
    unittest.main()
