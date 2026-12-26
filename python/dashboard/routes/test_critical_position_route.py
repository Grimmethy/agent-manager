"""GET /api/critical returns each item with position 1..N, oldest setAt first, through the real node CLI on a temp slot folder."""
import json
import os
import tempfile
import unittest
from pathlib import Path

from python.dashboard.routes import critical_state as route


class CriticalPositionRouteTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._old = os.environ.get("AGENT_MANAGER_CRITICAL_STATE_DIR")
        os.environ["AGENT_MANAGER_CRITICAL_STATE_DIR"] = self._tmp.name

    def tearDown(self):
        if self._old is None:
            os.environ.pop("AGENT_MANAGER_CRITICAL_STATE_DIR", None)
        else:
            os.environ["AGENT_MANAGER_CRITICAL_STATE_DIR"] = self._old
        self._tmp.cleanup()

    def _write(self, items):
        first = items[0] if items else {}
        Path(self._tmp.name, "critical-state.json").write_text(json.dumps({**first, "items": items}))

    def test_mixed_order_gets_positions_oldest_first_and_missing_setat_last(self):
        self._write([
            {"type": "task", "id": "T-new", "setAt": "2026-12-03T10:00:00.000Z", "setBy": "operator-ui"},
            {"type": "task", "id": "T-nodate", "setAt": None, "setBy": "operator-ui"},
            {"type": "task", "id": "T-old", "setAt": "2026-12-01T10:00:00.000Z", "setBy": "operator-ui"},
        ])
        payload, code = route.status()
        self.assertEqual(code, 200)
        self.assertEqual([i["id"] for i in payload["items"]], ["T-old", "T-new", "T-nodate"])
        self.assertEqual([i["position"] for i in payload["items"]], [1, 2, 3])
        self.assertEqual(payload["critical"]["id"], "T-old")

    def test_after_a_clear_the_rest_renumber_from_one(self):
        self._write([
            {"type": "task", "id": "T-A", "setAt": "2026-12-01T00:00:00.000Z", "setBy": "operator-ui"},
            {"type": "task", "id": "T-B", "setAt": "2026-12-02T00:00:00.000Z", "setBy": "operator-ui"},
        ])
        route.clear("T-A")
        payload, _ = route.status()
        self.assertEqual([(i["id"], i["position"]) for i in payload["items"]], [("T-B", 1)])


if __name__ == "__main__":
    unittest.main()
