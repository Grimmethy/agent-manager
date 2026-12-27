"""/api/instances with non-heartbeat files in the instances folder (2026-12-21: critical-suggestions.json, a JSON list, made the route answer 500 and the
Workers tab showed no lanes). A list, a damaged file and a dict with no instanceId are skipped; the real heartbeats are listed.

Run: .venv/bin/python -m unittest test_instances_heartbeat_guard -v   (from python/dashboard)
"""
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


def _hb(d, lane):
    rec = {"instanceId": lane, "status": "idle", "lastHeartbeat": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "pid": 1}
    (d / f"{lane}.json").write_text(json.dumps(rec))


class HeartbeatGuardTest(unittest.TestCase):
    def _get(self, d):
        with patch.object(app, "instances_dir", return_value=d), patch.object(app, "_expected_instance_ids", return_value=[]), \
                patch.object(app, "worker_lane_defs", return_value=[]):
            app.app.config["TESTING"] = True
            return app.app.test_client().get("/api/instances")

    def test_non_heartbeat_files_are_skipped(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            _hb(d, "worker-1")
            _hb(d, "reviewer")
            (d / "critical-suggestions.json").write_text(json.dumps([{"type": "task", "id": "adhoc-x-1"}]))
            (d / "damaged.json").write_text('{"instanceId": "worker-9", "lastHea')
            (d / "critical-state.json").write_text(json.dumps({"type": "task", "id": "adhoc-y-2", "items": []}))
            (d / "scalar.json").write_text("7")
            resp = self._get(d)
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(sorted(e["instanceId"] for e in resp.get_json()), ["reviewer", "worker-1"])

    def test_helper_answers_a_dict_with_an_instance_id_only(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            _hb(d, "worker-1")
            (d / "list.json").write_text("[1]")
            (d / "noid.json").write_text('{"status": "idle"}')
            (d / "bad.json").write_text("{")
            self.assertEqual(app.read_heartbeat_safe(d / "worker-1.json")["instanceId"], "worker-1")
            for name in ("list.json", "noid.json", "bad.json", "missing.json"):
                self.assertIsNone(app.read_heartbeat_safe(d / name), name)

    def test_stop_pipeline_names_heartbeats_only_and_leaves_other_files(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            _hb(d, "worker-1")
            (d / "critical-suggestions.json").write_text("[]")
            (d / "critical-state.json").write_text('{"type": "task", "id": "adhoc-y-2"}')
            with patch.object(app, "instances_dir", return_value=d), mock.patch.object(app.subprocess, "Popen"), mock.patch.object(app.subprocess, "run"):
                stopped = app._stop_pipeline(force=False)
            self.assertEqual(stopped, ["worker-1"])
            self.assertEqual(sorted(p.name for p in d.glob("*.json")), ["critical-state.json", "critical-suggestions.json"])


if __name__ == "__main__":
    unittest.main()
