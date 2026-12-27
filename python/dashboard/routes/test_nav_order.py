"""Tests for FF-3: the saved nav order (routes/nav_usage.py).

Run: cd python/dashboard && python -m unittest routes.test_nav_order -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from flask import Flask  # noqa: E402

from routes import nav_usage  # noqa: E402


class TestNavOrder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "dash-state"
        self._override = patch.object(nav_usage, "STATE_DIR_OVERRIDE", str(self.dir))
        self._override.start()
        app = Flask(__name__)
        app.config["TESTING"] = True
        app.register_blueprint(nav_usage.nav_usage_bp)
        self.client = app.test_client()
        self.path = self.dir / "nav-state.json"

    def tearDown(self):
        self._override.stop()
        self.tmp.cleanup()

    def test_post_round_trips_through_get(self):
        body = {"sections": ["system", "work", "quick"], "tabs": {"work": ["b", "a", "b"], "quick": ["x"]}}
        r = self.client.post("/api/nav/order", json=body)
        self.assertEqual(r.status_code, 200)
        expected = {"sections": ["system", "work"], "tabs": {"work": ["b", "a"]}}
        self.assertEqual(self.client.get("/api/nav/state").get_json()["order"], expected)

    def test_invalid_bodies_return_400(self):
        for bad in ([1], {"sections": "x"}, {"sections": [1]}, {"tabs": []}, {"tabs": {"work": "a"}}):
            r = self.client.post("/api/nav/order", json=bad)
            self.assertEqual(r.status_code, 400, bad)
        self.assertFalse(self.path.exists())

    def test_reset_removes_order_and_keeps_usage(self):
        nav_usage.record_usage([{"tabKey": "workers", "opens": 2, "visibleMs": 5}])
        before = json.loads(self.path.read_text())["tabUsage"]
        self.client.post("/api/nav/order", json={"sections": ["work"], "tabs": {}})
        self.assertEqual(json.loads(self.path.read_text())["tabUsage"], before)
        nav_usage.record_usage([{"tabKey": "workers", "opens": 1, "visibleMs": 1}])
        self.assertIn("order", json.loads(self.path.read_text()))
        self.assertEqual(self.client.delete("/api/nav/order").status_code, 200)
        stored = json.loads(self.path.read_text())
        self.assertNotIn("order", stored)
        self.assertIn("workers", stored["tabUsage"])
        self.assertNotIn("order", self.client.get("/api/nav/state").get_json())


if __name__ == "__main__":
    unittest.main()
