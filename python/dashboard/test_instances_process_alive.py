"""/api/instances processAlive (owner 2026-12-15, friction row 1243): a stale entry says whether the daemon behind its heartbeat is still running, so the
Workers tab can show "idle, waiting" (alive) or "dead" (gone). A fresh entry carries None.

Run: .venv/bin/python -m unittest test_instances_process_alive -v   (from python/dashboard)
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


def _hb(d, lane, pid, fresh=False, daemon_pid=None):
    last = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if fresh else "2026-01-01T00:00:00Z"
    rec = {"instanceId": lane, "status": "idle", "lastHeartbeat": last, "pid": pid, "currentTaskId": None, "currentPass": None}
    if daemon_pid is not None:
        rec["daemonPid"] = daemon_pid
    (d / f"{lane}.json").write_text(json.dumps(rec))


class ProcessAliveTest(unittest.TestCase):
    def test_stale_alive_stale_dead_and_fresh(self):
        gone = subprocess.Popen(["true"])
        gone.wait()
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            _hb(d, "worker-alive", os.getpid())
            _hb(d, "worker-dead", gone.pid)
            _hb(d, "worker-fresh", gone.pid, fresh=True)
            # the lane's own daemon decides, not the in-flight child pid the heartbeat may carry
            _hb(d, "worker-daemon", gone.pid, daemon_pid=os.getpid())
            ids = ["worker-alive", "worker-dead", "worker-fresh", "worker-daemon"]
            with patch.object(app, "instances_dir", return_value=d), patch.object(app, "_expected_instance_ids", return_value=ids), \
                    patch.object(app, "worker_lane_defs", return_value=[]):
                app.app.config["TESTING"] = True
                body = app.app.test_client().get("/api/instances").get_json()
        by = {e["instanceId"]: e for e in body}
        self.assertIs(by["worker-alive"]["stale"], True)
        self.assertIs(by["worker-alive"]["processAlive"], True)
        self.assertIs(by["worker-dead"]["processAlive"], False)
        self.assertIs(by["worker-daemon"]["processAlive"], True)
        self.assertIs(by["worker-fresh"]["stale"], False)
        self.assertIsNone(by["worker-fresh"]["processAlive"])


if __name__ == "__main__":
    unittest.main()
