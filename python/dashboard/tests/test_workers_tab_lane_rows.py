"""FF-4/4b: /api/instances returns one row per lane with currentPass, and no reviewer row when the lane review flag is on.

Run: python3 -m pytest -q -rfE python/dashboard/tests/test_workers_tab_lane_rows.py
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import app  # noqa: E402

LANES = ["worker-3090", "worker-p40", "worker-rx580"]


def _write_heartbeat(inst_dir: Path, instance_id: str, current_pass, status="working"):
    now = datetime.now(timezone.utc).isoformat()
    data = {
        "instanceId": instance_id,
        "status": status,
        "pid": 1000,
        "model": "test-model",
        "currentTaskId": None,
        "currentPass": current_pass,
        "lastHeartbeat": now,
        "stateSince": now,
    }
    (inst_dir / f"{instance_id}.json").write_text(json.dumps(data), encoding="utf-8")


class TestWorkersTabLaneRows(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.inst_dir = Path(self.tmp.name) / "instances"
        self.inst_dir.mkdir()
        # Three lanes: one working a pass, one with a null currentPass (idle), one working a pass.
        _write_heartbeat(self.inst_dir, "worker-3090", "implement")
        _write_heartbeat(self.inst_dir, "worker-p40", None, status="idle")
        _write_heartbeat(self.inst_dir, "worker-rx580", "review")
        # A reviewer heartbeat that the flag must hide.
        _write_heartbeat(self.inst_dir, "reviewer", "review")
        self.env = patch.dict(os.environ, {"AGENT_MANAGER_LANE_DOES_REVIEW": "true"})
        self.env.start()
        self.patches = [
            patch.object(app, "instances_dir", return_value=self.inst_dir),
            patch.object(app, "_expected_instance_ids", return_value=[]),
            patch.object(app, "queue_dir", return_value=Path(self.tmp.name)),
            patch.object(app, "_active_project_label", return_value=None),
            patch.object(app, "worker_lane_defs", return_value=[]),
        ]
        for p in self.patches:
            p.start()
        app.app.config["TESTING"] = True
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.env.stop()
        self.tmp.cleanup()

    def _instances(self):
        resp = self.client.get("/api/instances")
        self.assertEqual(resp.status_code, 200)
        return resp.get_json()

    def test_one_entry_per_lane_and_no_reviewer_row(self):
        entries = self._instances()
        ids = [e["instanceId"] for e in entries]
        self.assertEqual(len(entries), len(LANES), ids)
        self.assertEqual(sorted(ids), sorted(LANES))
        self.assertNotIn("reviewer", ids)

    def test_every_lane_carries_current_pass_key(self):
        for entry in self._instances():
            self.assertIn("currentPass", entry, entry.get("instanceId"))

    def test_null_current_pass_does_not_raise(self):
        by_id = {e["instanceId"]: e for e in self._instances()}
        self.assertIsNone(by_id["worker-p40"]["currentPass"])
        self.assertEqual(by_id["worker-3090"]["currentPass"], "implement")
        self.assertEqual(by_id["worker-rx580"]["currentPass"], "review")

    def test_status_badge_expression_is_pinned(self):
        # workers-tab.js line 484 is the lane status badge. Each comparison in it is a mutant target:
        # the === on 'paused' and 'warming', the || between them, the stale branch and the null fallback.
        js_path = Path(__file__).resolve().parent.parent / "static" / "js" / "workers-tab.js"
        js = js_path.read_text(encoding="utf-8")
        snippets = [
            "inst.status === 'paused' || inst.status === 'warming' ? statusLabel(inst.status, inst.currentPass)",
            "inst.stale ? workerStaleBadge(inst, gpuSessionActive).label",
            "(inst.currentPass == null ? '-' : escapeHtml(inst.currentPass))",
        ]
        for snippet in snippets:
            self.assertEqual(js.count(snippet), 1, snippet)


if __name__ == "__main__":
    unittest.main()
