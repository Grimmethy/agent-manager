"""Tests for dirty_hold_card: rendering and the three POST routes, with a fake reader and runner (no node, git or repo)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from flask import Flask  # noqa: E402

import dirty_hold_card as dh  # noqa: E402

HOLDS = [{"repo": "/r/a", "files": ["x.js", "<b>y</b>"], "writer": {"x.js": "w1"}, "at": "2026-12-01T00:00:00Z"}]


class CardTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.fail = False
        self._orig = (dh.read_holds, dh.run_action)
        dh.read_holds = lambda: HOLDS
        dh.run_action = self._run
        app = Flask(__name__)
        app.register_blueprint(dh.dirty_hold_bp)
        self.client = app.test_client()

    def tearDown(self):
        dh.read_holds, dh.run_action = self._orig

    def _run(self, action, repo):
        self.calls.append((action, repo))
        return (False, "boom") if self.fail else (True, None)

    def test_render_labels_and_forbidden_elements(self):
        out = dh.render_card(HOLDS)
        for label in (">stash<", ">commit<", ">Requeue blocked<"):
            self.assertIn(label, out)
        low = out.lower()
        for bad in ("<input", "<textarea", "discard"):
            self.assertNotIn(bad, low)
        self.assertIn("w1", out)
        self.assertIn("unknown", out)
        self.assertIn("2026-12-01", out)
        self.assertNotIn("<b>y</b>", out)
        self.assertIn("&lt;b&gt;y&lt;/b&gt;", out)

    def test_empty_state(self):
        self.assertIn("No held repos", dh.render_card([]))

    def test_each_route_runs_its_action_once(self):
        for route, action in (("stash", "stash"), ("commit", "commit"), ("requeue-blocked", "requeue")):
            self.calls.clear()
            r = self.client.post(f"/api/dirty-hold/{route}", data={"repo": "/r/a"})
            self.assertEqual(r.status_code, 200)
            self.assertIn(b'id="dirty-hold-card"', r.data)
            self.assertEqual(self.calls, [(action, "/r/a")])

    def test_unknown_repo_404_no_action(self):
        r = self.client.post("/api/dirty-hold/stash", data={"repo": "/r/nope"})
        self.assertEqual(r.status_code, 404)
        self.assertEqual(self.calls, [])

    def test_runner_failure_502_card_still_rendered(self):
        self.fail = True
        r = self.client.post("/api/dirty-hold/commit", data={"repo": "/r/a"})
        self.assertEqual(r.status_code, 502)
        self.assertIn(b'id="dirty-hold-card"', r.data)
        self.assertIn(b"boom", r.data)

    def test_get_card(self):
        r = self.client.get("/api/dirty-hold/card")
        self.assertEqual(r.status_code, 200)
        self.assertIn(b"/r/a", r.data)


if __name__ == "__main__":
    unittest.main()
