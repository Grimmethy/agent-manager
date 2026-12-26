"""The Workers tab's card for the hubsplit worker (routes/pipeline_ops_workers.py; agent-manager-pipeline-ops src/hubsplit-worker.js, docs/failure-investigation.md), 2026-12-16.

A separate file on purpose: test_pipeline_ops_workers.py sits under the size ratchet. Everything the route reads lives in a temp HOME.
Run: .venv/bin/python -m unittest python.dashboard.test_pipeline_ops_workers_hubsplit -v   (from the repo root)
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
from routes import pipeline_ops_workers as po  # noqa: E402


class HubsplitCard(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="po-hubsplit-")
        self.state = os.path.join(self.home, ".local", "state", "pipeline-ops")
        patch = mock.patch.dict(os.environ, {"HOME": self.home})
        patch.start()
        self.addCleanup(patch.stop)
        self.client = app.app.test_client()

    def test_hubsplit_is_a_worker(self):
        self.assertIn("hubsplit", po.WORKERS)

    def test_its_paths_follow_the_worker_name(self):
        env = {"HOME": "/h"}
        base = os.path.join("/h", ".local", "state", "pipeline-ops")
        self.assertEqual(po.ledger_path("hubsplit", env), os.path.join(base, "hubsplit-ledger.jsonl"))
        self.assertEqual(po.switch_path("hubsplit", env), os.path.join(base, "hubsplit-disabled"))

    def test_without_a_trace_it_is_not_configured_and_with_a_ledger_it_is(self):
        self.assertEqual(self.client.get("/api/pipeline-ops-workers").get_json()["workers"]["hubsplit"], {"configured": False, "name": "hubsplit"})
        os.makedirs(self.state)
        row = {"at": "2020-01-01T12:00:00Z", "mode": "dry-run", "key": "many-files", "version": "2", "outcome": "WOULD-FILE", "reason": "2 hubs this week", "evidence_keys": [],
               "factsKey": "f", "phase": "result", "action": "file-fix", "result": "dry-run: not executed"}
        with open(os.path.join(self.state, "hubsplit-ledger.jsonl"), "w") as f:
            f.write(json.dumps(row) + "\n")
        got = self.client.get("/api/pipeline-ops-workers").get_json()["workers"]["hubsplit"]
        self.assertTrue(got["configured"])
        self.assertEqual((got["mode"], got["decisions"], got["items"]["byOutcome"]), ("dry-run", 1, {"WOULD-FILE": 1}))

    def test_the_off_switch_writes_and_removes_only_its_own_marker(self):
        r = self.client.post("/api/pipeline-ops-workers/hubsplit/enabled", json={"enabled": False})
        self.assertEqual((r.status_code, r.get_json()["name"], r.get_json()["switch"]["disabled"]), (200, "hubsplit", True))
        self.assertEqual(os.listdir(self.state), ["hubsplit-disabled"])
        r = self.client.post("/api/pipeline-ops-workers/hubsplit/enabled", json={"enabled": True})
        self.assertEqual(os.listdir(self.state), [])


if __name__ == "__main__":
    unittest.main()
