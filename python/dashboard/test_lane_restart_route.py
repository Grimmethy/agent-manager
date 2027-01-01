"""POST /api/instances/<id>/restart (HUB1316, 2026-12-08): the Workers tab Restart button. It runs the real scripts/restart-lane.sh against a temp
instances dir and a stand-in lane process (a file named local-worker.sh run as `bash <dir>/local-worker.sh <lane>`), so the test proves the marker is
written and only that process is signalled. The pipeline start/stop/restart helpers fail the test if they are called.

Run: .venv/bin/python -m unittest test_lane_restart_route -v   (from python/dashboard)
"""
import contextlib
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
        for lane in ("worker-nope", "reviewer-abc"):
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
    """A merge that changes a file the reviewer loads names 'reviewer' in restartNeeded, never in restartAvailable (the plugin Restart button list)."""

    def setUp(self):
        import routes.pipeline_1_more as p1
        self.p1 = p1
        self.client = app.app.test_client()

    def _merge(self, changed=None, read_error=None):
        p1 = self.p1
        context = {"match": {}, "main_branch": "master", "repo_root": "/unused", "scope": None, "fetchedAt": 0, "skippedWaivedPieces": []}
        noop = lambda: {"synced": True}
        if read_error is not None:
            changed_paths = mock.patch.object(p1, "_branch_changed_paths", side_effect=read_error)
        else:
            changed_paths = mock.patch.object(p1, "_branch_changed_paths", return_value=changed)
        patches = [
            mock.patch.object(app, "get_active_repo_root", return_value="/unused"),
            mock.patch("branch_projects.resolve_scope", return_value=None),
            mock.patch.object(p1, "_validate_and_authorize_merge", return_value=context),
            mock.patch.object(p1, "_apply_lock_busy", return_value=False),
            mock.patch.object(p1, "_execute_git_merge", return_value=None),
            mock.patch.object(p1, "_post_merge_steps", return_value=(("syncing", noop), ("stamping", noop), ("closing", noop))),
            mock.patch.object(p1, "_plugins_behind_after_merge", return_value=([], 0.0, 0)),
            changed_paths,
        ]
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            resp = self.client.post("/api/git/branches/agent/fix-x/merge", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        return resp.get_json()

    def test_a_changed_reviewer_loaded_file_names_the_reviewer(self):
        body = self._merge(changed=["README.md", "scripts/agent-manager-common.sh"])
        self.assertTrue(body["succeeded"])
        self.assertIn("reviewer", body["restartNeeded"])
        self.assertNotIn("reviewer", body["restartAvailable"])

    def test_a_changed_unrelated_file_does_not_name_the_reviewer(self):
        body = self._merge(changed=["python/dashboard/app.py", "docs/notes.md"])
        self.assertTrue(body["succeeded"])
        self.assertNotIn("reviewer", body["restartNeeded"])

    def test_an_empty_changed_list_does_not_name_the_reviewer(self):
        body = self._merge(changed=[])
        self.assertTrue(body["succeeded"])
        self.assertNotIn("reviewer", body["restartNeeded"])
        self.assertNotIn("reviewer", body["restartAvailable"])

    def test_each_reviewer_loaded_file_on_its_own_names_the_reviewer(self):
        for path in sorted(self.p1.REVIEWER_LOADED_PATHS):
            with self.subTest(path=path):
                body = self._merge(changed=[path])
                self.assertIn("reviewer", body["restartNeeded"])
                self.assertNotIn("reviewer", body["restartAvailable"])

    def test_a_path_that_only_looks_like_a_reviewer_file_does_not_name_the_reviewer(self):
        for path in ("scripts/agent-manager-common.sh.orig", "scripts/review-runner.sh.bak", "old/scripts/orc-common.sh", "scripts/lib/agent-manager-common.sh"):
            with self.subTest(path=path):
                body = self._merge(changed=[path])
                self.assertNotIn("reviewer", body["restartNeeded"])

    def test_a_failed_read_of_the_changed_paths_still_returns_the_merge(self):
        body = self._merge(read_error=RuntimeError("git diff failed"))
        self.assertTrue(body["succeeded"])
        self.assertNotIn("reviewer", body["restartNeeded"])


class ReviewerRestartRouteTest(unittest.TestCase):
    """POST /api/instances/reviewer[-<n>]/restart: one SIGTERM to the review-runner pid, through an injected fake signal function. Nothing real is signalled."""

    def setUp(self):
        import routes.instances as instances
        self.instances = instances
        self._tmp = TemporaryDirectory()
        self.pids = Path(self._tmp.name) / "pids"
        self.pids.mkdir()
        self.sent = []
        self._patches = [
            mock.patch.dict(os.environ, {"AGENT_MANAGER_PID_DIR": str(self.pids)}),
            mock.patch.object(app, "worker_lane_ids", return_value=[]),
            mock.patch.object(instances, "_send_signal", side_effect=lambda pid, sig: self.sent.append((pid, sig))),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def test_matching_pid_gets_exactly_one_sigterm(self):
        import signal
        (self.pids / "review-runner.pid").write_text("4242\n")
        with mock.patch.object(self.instances, "_proc_cmdline", return_value="bash /repo/scripts/review-runner.sh reviewer"):
            resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["note"], "the reviewer restarts after its current review")
        self.assertEqual(self.sent, [(4242, signal.SIGTERM)])

    def test_numbered_reviewer_reads_its_own_pid_file(self):
        import signal
        (self.pids / "review-runner-2.pid").write_text("4343\n")
        with mock.patch.object(self.instances, "_proc_cmdline", return_value="bash /repo/scripts/review-runner.sh reviewer-2"):
            resp = self.client.post("/api/instances/reviewer-2/restart", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertEqual(self.sent, [(4343, signal.SIGTERM)])

    def test_pid_file_pointing_at_another_process_is_refused_with_a_reason(self):
        (self.pids / "review-runner.pid").write_text(f"{os.getpid()}\n")
        resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 409)
        body = resp.get_json()
        self.assertFalse(body["ok"])
        self.assertIn("is not scripts/review-runner.sh", body["error"])
        self.assertEqual(self.sent, [])

    def test_missing_pid_file_answers_not_running_without_a_signal(self):
        resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"], "not running")
        self.assertEqual(self.sent, [])

    def test_unreadable_pid_file_answers_not_running_with_ok_false(self):
        (self.pids / "review-runner.pid").mkdir()
        resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"], "not running")
        self.assertEqual(self.sent, [])

    def test_non_integer_pid_file_is_refused_with_409(self):
        (self.pids / "review-runner.pid").write_text("notanumber\n")
        resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 409)
        body = resp.get_json()
        self.assertFalse(body["ok"])
        self.assertIn("does not hold a pid", body["error"])
        self.assertEqual(self.sent, [])

    def test_zero_pid_file_is_refused_with_409_and_nothing_is_signalled(self):
        (self.pids / "review-runner.pid").write_text("0\n")
        resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 409)
        body = resp.get_json()
        self.assertFalse(body["ok"])
        self.assertIn("does not hold a pid", body["error"])
        self.assertEqual(self.sent, [])

    def test_negative_pid_file_is_refused_with_409_and_nothing_is_signalled(self):
        (self.pids / "review-runner.pid").write_text("-1\n")
        resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 409)
        body = resp.get_json()
        self.assertFalse(body["ok"])
        self.assertIn("does not hold a pid", body["error"])
        self.assertEqual(self.sent, [])

    def test_pid_file_in_the_configured_pid_dir_is_the_one_read(self):
        (self.pids / "review-runner.pid").write_text("4242\n")
        with mock.patch.object(self.instances, "_proc_cmdline", return_value="sleep 30"):
            resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 409)
        body = resp.get_json()
        self.assertFalse(body["ok"])
        self.assertEqual(body["pid"], 4242)
        self.assertIn("is not scripts/review-runner.sh", body["error"])
        self.assertEqual(self.sent, [])

    def test_pid_dir_falls_back_to_home_when_the_env_var_is_unset(self):
        import signal
        home = Path(self._tmp.name) / "home"
        home_pids = home / ".local" / "state" / "agent-manager" / "pids"
        home_pids.mkdir(parents=True)
        (home_pids / "review-runner.pid").write_text("4242\n")
        with mock.patch.dict(os.environ, {"HOME": str(home)}):
            os.environ.pop("AGENT_MANAGER_PID_DIR", None)
            with mock.patch.object(self.instances, "_proc_cmdline", return_value="bash /repo/scripts/review-runner.sh reviewer"):
                resp = self.client.post("/api/instances/reviewer/restart", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertTrue(resp.get_json()["ok"])
        self.assertEqual(self.sent, [(4242, signal.SIGTERM)])

    def test_unknown_name_is_404_and_nothing_is_signalled(self):
        (self.pids / "review-runner.pid").write_text("4242\n")
        for name in ("reviewer-abc", "reviewers", "reviewer-"):
            resp = self.client.post(f"/api/instances/{name}/restart", json={})
            self.assertEqual(resp.status_code, 404, name)
        self.assertEqual(self.sent, [])


if __name__ == "__main__":
    unittest.main()
