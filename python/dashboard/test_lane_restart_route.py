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


if __name__ == "__main__":
    unittest.main()
