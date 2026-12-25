"""GET /api/owner-holds is registered on the dashboard app (2026-12-06).

The row builder (routes/owner_holds.py, FF-1) existed but its blueprint was never
registered, so the Workers-tab owner-holds strip got a 404. Everything the route
reads lives in a temp dir. Run: .venv/bin/python -m unittest
tests.dashboard.test_owner_holds_route -v   (from the repo root)
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent / "python" / "dashboard"))

import app  # noqa: E402
from routes import owner_holds as oh  # noqa: E402

_ISO_DIR = tempfile.mkdtemp(prefix="owner-holds-route-tests-")
_SWITCH_DIR = os.path.join(_ISO_DIR, "switches")
os.makedirs(_SWITCH_DIR, exist_ok=True)
_ISO_ENV = mock.patch.dict(
    os.environ,
    {
        "HOME": _ISO_DIR,
        "OWNER_HOLDS_SWITCH_DIR": _SWITCH_DIR,
        "AGENT_MANAGER_PIPELINE_DIR": os.path.join(_ISO_DIR, "queue"),
        "HUB_INDEX_PATH": os.path.join(_ISO_DIR, "hub-index.json"),
        "STALLED_LEDGER_PATH": os.path.join(_ISO_DIR, "stalled-ledger.jsonl"),
        "NEEDSWORK_LEDGER_PATH": os.path.join(_ISO_DIR, "needswork-ledger.jsonl"),
    },
)


def setUpModule():
    _ISO_ENV.start()


def tearDownModule():
    _ISO_ENV.stop()


class OwnerHoldsRouteTest(unittest.TestCase):
    def setUp(self):
        self.client = app.app.test_client()

    def test_route_is_registered(self):
        rules = {r.rule for r in app.app.url_map.iter_rules()}
        self.assertIn("/api/owner-holds", rules)

    def test_route_returns_the_builder_output_as_json(self):
        sample = {"count": 1, "bySource": {"switch": 1}, "rows": [{"source": "switch", "title": "x"}]}
        with mock.patch.object(oh, "build_owner_holds", return_value=sample):
            resp = self.client.get("/api/owner-holds")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), sample)

    def test_route_answers_json_on_an_empty_temp_state(self):
        # With nothing configured the builder answers {"configured": False}; the route passes it through.
        resp = self.client.get("/api/owner-holds")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), oh.build_owner_holds())


if __name__ == "__main__":
    unittest.main()
