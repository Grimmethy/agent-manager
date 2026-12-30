"""FF-1: the Claude pause dashboard control is gone. POST /api/claude-pause no longer exists (404) and GET /api/worker-models no longer reports a claudePaused field.

Run: .venv/bin/python -m unittest python.dashboard.test_claude_pause_removed -v
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class ClaudePauseRemovedTest(unittest.TestCase):
    def setUp(self):
        self.client = app.app.test_client()

    def test_claude_pause_route_is_gone(self):
        resp = self.client.post("/api/claude-pause", json={"paused": True})
        self.assertEqual(resp.status_code, 404)

    def test_worker_models_has_no_claude_paused_field(self):
        resp = self.client.get("/api/worker-models")
        self.assertEqual(resp.status_code, 200)
        self.assertNotIn("claudePaused", resp.get_json())


if __name__ == "__main__":
    unittest.main()
