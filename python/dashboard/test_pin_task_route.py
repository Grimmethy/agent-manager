"""POST /api/pin-task, /api/unpin-task and GET /api/pinned-lanes (2026-12-01): the routes run src/pinned-lane-cli.js as a REAL node process against a temp
world (a lanes registry with one cloud lane, a gateway unit file, a fake `systemctl` executable on PATH, a temp switch dir and pipeline).

Run: .venv/bin/python -m unittest python.dashboard.test_pin_task_route -v
"""
import json
import os
import stat
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

LANE = "worker-pintest"
FAKE = """#!/bin/bash
echo "$@" >> "$FAKE_LOG"
verb=$2; unit=$3; st="$FAKE_STATE/$unit"
case $verb in
  start) touch "$st";;
  stop) rm -f "$st";;
  is-active) if [ -f "$st" ]; then echo active; else echo inactive; exit 3; fi;;
esac
"""


class PinTaskRouteTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        r = self.root = Path(self._tmp.name)
        for d in ("bin", "units", "state", "switch", "queue/pending", f"queue/drafting/{LANE}"):
            (r / d).mkdir(parents=True)
        (r / "lanes.json").write_text(json.dumps([{"gpu": "pintest", "ollamaUrl": "http://127.0.0.1:7999", "model": "claude-haiku-5-5", "provider": "cloud", "taskClasses": ["adhoc"]}]))
        (r / "units" / "cloud-providers-gw99.service").write_text("[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7999\n")
        sc = r / "bin" / "systemctl"
        sc.write_text(FAKE)
        sc.chmod(sc.stat().st_mode | stat.S_IXUSR)
        (r / "switch" / LANE).write_text("{}\n")
        (r / "queue" / "pending" / "t1.json").write_text(json.dumps({"id": "t1", "history": []}))
        env = {
            "HOME": "/nonexistent-home", "PATH": f"{r / 'bin'}:{os.environ['PATH']}", "AGENT_MANAGER_LANES_PATH": str(r / "lanes.json"), "AGENT_MANAGER_LOCAL_GPU": "3090",
            "AGENT_MANAGER_SYSTEMD_USER_DIR": str(r / "units"), "AGENT_MANAGER_DISABLED_WORKERS_DIR": str(r / "switch"), "AGENT_MANAGER_PINNED_LANES_DIR": str(r / "pins"),
            "FAKE_LOG": str(r / "systemctl.log"), "FAKE_STATE": str(r / "state"),
        }
        self._patches = [mock.patch.dict(os.environ, env), mock.patch.object(app, "get_pipeline_dir", return_value=r)]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def test_pin_then_status_then_unpin(self):
        rv = self.client.post("/api/pin-task", json={"taskId": "t1", "laneId": LANE})
        self.assertEqual(rv.status_code, 200, rv.get_data(as_text=True))
        self.assertEqual(rv.get_json()["state"], "waiting")
        self.assertFalse((self.root / "switch" / LANE).exists(), "the lane is on")
        self.assertTrue((self.root / "state" / "cloud-providers-gw99.service").exists(), "the gateway is up")
        self.assertEqual(json.loads((self.root / "queue" / "pending" / "t1.json").read_text())["pinnedWorker"], LANE)
        st = self.client.get("/api/pinned-lanes").get_json()
        self.assertEqual([(p["laneId"], p["position"]) for p in st["pins"]], [(LANE, "waiting")])
        rv = self.client.post("/api/unpin-task", json={"laneId": LANE})
        self.assertEqual(rv.status_code, 200, rv.get_data(as_text=True))
        self.assertTrue((self.root / "switch" / LANE).exists(), "the lane is off again")
        self.assertFalse((self.root / "state" / "cloud-providers-gw99.service").exists(), "the gateway is down")

    def test_refusals_are_409_and_change_nothing(self):
        rv = self.client.post("/api/pin-task", json={"taskId": "ghost", "laneId": LANE})
        self.assertEqual(rv.status_code, 409)
        self.assertIn("not in queue/pending", rv.get_json()["error"])
        self.assertFalse((self.root / "queue" / "pending" / "ghost.json").exists(), "no invented task")
        self.assertTrue((self.root / "switch" / LANE).exists())
        self.assertEqual(self.client.post("/api/pin-task", json={"taskId": "t1"}).status_code, 400)
        self.assertEqual(self.client.post("/api/unpin-task", json={"laneId": LANE}).status_code, 409)


if __name__ == "__main__":
    unittest.main()
