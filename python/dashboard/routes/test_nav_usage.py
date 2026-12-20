"""Tests for FF-1: the tab usage store (routes/nav_usage.py).

Run: cd python/dashboard && python -m unittest routes.test_nav_usage -v

Every test points the store at a temp dir and uses a minimal Flask app holding only
nav_usage_bp, so nothing touches the live dashboard state dir.
"""
import json
import os
import sys
import tempfile
import threading
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from flask import Flask  # noqa: E402

from routes import nav_usage  # noqa: E402

TODAY = date(2026, 12, 20)


def _make_client():
    app = Flask(__name__)
    app.config["TESTING"] = True
    app.register_blueprint(nav_usage.nav_usage_bp)
    return app.test_client()


class _TempStore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "dash-state"
        self._override = patch.object(nav_usage, "STATE_DIR_OVERRIDE", str(self.dir))
        self._override.start()
        self.path = self.dir / "nav-state.json"

    def tearDown(self):
        self._override.stop()
        self.tmp.cleanup()

    def _stored(self):
        return json.loads(self.path.read_text(encoding="utf-8"))


class TestRollOff(_TempStore):
    def test_buckets_older_than_seven_days_are_dropped_on_write(self):
        old = (TODAY - timedelta(days=7)).isoformat()      # 8th day back: out of the window
        edge = (TODAY - timedelta(days=6)).isoformat()     # 7th day: kept
        seed = {"version": 1, "tabUsage": {
            "workers": {old: {"opens": 5, "visibleMs": 100}, edge: {"opens": 2, "visibleMs": 50}},
            "gone": {old: {"opens": 9, "visibleMs": 9}},
        }}
        nav_usage.write_atomic(self.path, seed)
        nav_usage.record_usage([{"tabKey": "workers", "opens": 1, "visibleMs": 10}], today=TODAY)
        usage = self._stored()["tabUsage"]
        self.assertNotIn(old, usage["workers"])
        self.assertEqual(usage["workers"][edge], {"opens": 2, "visibleMs": 50})
        self.assertEqual(usage["workers"][TODAY.isoformat()], {"opens": 1, "visibleMs": 10})
        self.assertNotIn("gone", usage, "a tab key with no days left is dropped")

    def test_same_day_batches_accumulate(self):
        for _ in range(3):
            nav_usage.record_usage([{"tabKey": "models", "opens": 1, "visibleMs": 250}], today=TODAY)
        self.assertEqual(self._stored()["tabUsage"]["models"][TODAY.isoformat()], {"opens": 3, "visibleMs": 750})

    def test_read_prunes_without_writing(self):
        old = (TODAY - timedelta(days=10)).isoformat()
        nav_usage.write_atomic(self.path, {"version": 1, "tabUsage": {"x": {old: {"opens": 1, "visibleMs": 1}}}})
        before = self.path.read_bytes()
        self.assertEqual(nav_usage.read_usage(today=TODAY), {})
        self.assertEqual(self.path.read_bytes(), before)


class TestAtomicWrite(_TempStore):
    def test_failed_replace_leaves_original_intact_and_no_temp_files(self):
        nav_usage.record_usage([{"tabKey": "a", "opens": 1, "visibleMs": 1}], today=TODAY)
        before = self.path.read_bytes()
        with patch.object(nav_usage.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                nav_usage.record_usage([{"tabKey": "a", "opens": 1, "visibleMs": 1}], today=TODAY)
        self.assertEqual(self.path.read_bytes(), before)
        leftovers = [p.name for p in self.dir.iterdir() if p.name.endswith(".tmp")]
        self.assertEqual(leftovers, [])

    def test_failed_write_returns_500(self):
        with patch.object(nav_usage.os, "replace", side_effect=OSError("disk full")):
            r = _make_client().post("/api/nav/usage", json={"items": [{"tabKey": "a", "opens": 1, "visibleMs": 0}]})
        self.assertEqual(r.status_code, 500)

    def test_corrupt_file_is_archived_and_store_starts_empty(self):
        self.dir.mkdir(parents=True)
        self.path.write_text("{not json", encoding="utf-8")
        nav_usage.record_usage([{"tabKey": "a", "opens": 1, "visibleMs": 0}], today=TODAY)
        archived = [p for p in self.dir.iterdir() if p.name.startswith("nav-state.json.corrupt-")]
        self.assertEqual(len(archived), 1)
        self.assertEqual(archived[0].read_text(encoding="utf-8"), "{not json")
        self.assertEqual(self._stored()["tabUsage"], {"a": {TODAY.isoformat(): {"opens": 1, "visibleMs": 0}}})


class TestConcurrentPosts(_TempStore):
    def test_twenty_concurrent_posts_total_twenty(self):
        client = _make_client()
        statuses = []
        barrier = threading.Barrier(20)

        def post():
            barrier.wait()
            r = client.post("/api/nav/usage", json={"items": [{"tabKey": "workers", "opens": 1, "visibleMs": 5}]})
            statuses.append(r.status_code)

        threads = [threading.Thread(target=post) for _ in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(statuses, [200] * 20)
        days = self._stored()["tabUsage"]["workers"]
        self.assertEqual(sum(b["opens"] for b in days.values()), 20)
        self.assertEqual(sum(b["visibleMs"] for b in days.values()), 100)


class TestSurvivesRestart(_TempStore):
    def test_counts_survive_a_fresh_app(self):
        first = _make_client()
        self.assertEqual(first.post("/api/nav/usage", json={"items": [
            {"tabKey": "joblist", "opens": 2, "visibleMs": 3000},
            {"tabKey": "phone-only", "opens": 1, "visibleMs": 0},
        ]}).status_code, 200)
        second = _make_client()  # a new app instance reading the same file, as after a restart
        usage = second.get("/api/nav/state").get_json()["tabUsage"]
        self.assertEqual(sum(b["opens"] for b in usage["joblist"].values()), 2)
        self.assertEqual(sum(b["visibleMs"] for b in usage["joblist"].values()), 3000)
        self.assertIn("phone-only", usage)

    def test_get_on_missing_file_is_empty(self):
        self.assertEqual(_make_client().get("/api/nav/state").get_json(), {"tabUsage": {}})


class TestValidation(_TempStore):
    def _post(self, body):
        return _make_client().post("/api/nav/usage", json=body)

    def test_bad_bodies_are_400_and_write_nothing(self):
        bad = [
            {},
            {"items": "x"},
            {"items": [{"tabKey": "", "opens": 1, "visibleMs": 0}]},
            {"items": [{"tabKey": "a", "opens": -1, "visibleMs": 0}]},
            {"items": [{"tabKey": "a", "opens": 1}]},
            {"items": [{"tabKey": "a", "opens": True, "visibleMs": 0}]},
            {"items": [{"tabKey": "a", "opens": 1.5, "visibleMs": 0}]},
        ]
        for body in bad:
            r = self._post(body)
            self.assertEqual(r.status_code, 400, body)
            self.assertFalse(r.get_json()["ok"])
        self.assertFalse(self.path.exists())

    def test_non_json_body_is_400(self):
        r = _make_client().post("/api/nav/usage", data="nope", content_type="text/plain")
        self.assertEqual(r.status_code, 400)

    def test_beacon_style_text_plain_json_is_accepted(self):
        r = _make_client().post("/api/nav/usage", data=json.dumps({"items": [{"tabKey": "a", "opens": 1, "visibleMs": 0}]}),
                                content_type="text/plain")
        self.assertEqual(r.status_code, 200)


class TestStateDir(unittest.TestCase):
    def test_env_override(self):
        with patch.object(nav_usage, "STATE_DIR_OVERRIDE", None), patch.dict(os.environ, {nav_usage.STATE_DIR_ENV: "/x/y"}):
            self.assertEqual(nav_usage.state_path(), Path("/x/y/nav-state.json"))


if __name__ == "__main__":
    unittest.main()
