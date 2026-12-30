"""Tests for GET and POST /api/feature-rank (routes/feature_rank.py). The pure functions are tested with an injected runner; the end-to-end tests run the real
`node src/feature-rank.js` against a temporary instances folder (AGENT_MANAGER_INSTANCES_DIR), so the real rank map is never read or written.

Run: .venv/bin/python -m unittest python.dashboard.test_feature_rank_routes -v
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
from routes import feature_rank as route  # noqa: E402


def fake_run(stdout="", returncode=0, stderr=""):
    return lambda command, stdin_text=None: subprocess.CompletedProcess(["node", command], returncode, stdout, stderr)


class PureTest(unittest.TestCase):
    def test_push_refuses_a_body_that_is_not_an_object_without_running_node(self):
        calls = []
        for body in (None, [1], "x", 3):
            payload, code = route.push(body, run=lambda *a: calls.append(a))
            self.assertEqual((code, payload["ok"]), (400, False))
        self.assertEqual(calls, [])

    def test_push_maps_the_command_result_to_200_400_and_500(self):
        self.assertEqual(route.push({"a": 1}, run=fake_run('{"ok": true, "count": 1, "receivedAt": "T"}\n')), ({"ok": True, "count": 1, "receivedAt": "T"}, 200))
        payload, code = route.push({"a": "x"}, run=fake_run('{"ok": false, "error": "feature-rank: rank for \\"a\\" must be an integer"}\n', 1))
        self.assertEqual(code, 400)
        self.assertIn("must be an integer", payload["error"])
        self.assertEqual(route.push({"a": 1}, run=fake_run("", 1, "boom"))[1], 500)
        self.assertEqual(route.push({"a": 1}, run=fake_run('{"ok": true}', 3))[1], 500)

        def missing(*_a):
            raise FileNotFoundError("node")
        payload, code = route.push({"a": 1}, run=missing)
        self.assertEqual((code, payload["ok"]), (500, False))

    def test_push_sends_the_whole_map_on_stdin(self):
        seen = []
        route.push({"b": 2, "a": 1}, run=lambda command, stdin_text=None: seen.append((command, json.loads(stdin_text))) or subprocess.CompletedProcess([], 0, '{"ok": true, "count": 2, "receivedAt": "T"}', ""))
        self.assertEqual(seen, [("write", {"b": 2, "a": 1})])

    def test_status_passes_the_command_answer_through_and_counts_a_broken_command_as_unreadable(self):
        good = {"ranks": {"a": 1}, "meta": {}, "receivedAt": "T", "count": 1, "synced": True, "reason": None}
        self.assertEqual(route.status(run=fake_run(json.dumps(good))), good)
        unreadable = {"ranks": {}, "meta": {}, "receivedAt": None, "count": 0, "synced": False, "reason": "unreadable"}
        self.assertEqual(route.status(run=fake_run("", 1, "boom")), unreadable)
        self.assertEqual(route.status(run=fake_run("not json")), unreadable)

        def missing(*_a):
            raise FileNotFoundError("node")
        self.assertEqual(route.status(run=missing), unreadable)

    def test_status_passes_meta_through_unchanged_and_defaults_it_to_an_empty_object(self):
        meta = {"a": {"rank": 1, "repo": "x", "done": True}}
        answer = {"ranks": {"a": 1}, "meta": meta, "receivedAt": "T", "count": 1, "synced": True, "reason": None}
        self.assertEqual(route.status(run=fake_run(json.dumps(answer)))["meta"], meta)
        without = {"ranks": {"a": 1}, "receivedAt": "T", "count": 1, "synced": True, "reason": None}
        self.assertEqual(route.status(run=fake_run(json.dumps(without)))["meta"], {})

    def test_get_route_returns_meta_from_the_status_answer(self):
        meta = {"a": {"rank": 1, "repo": "x", "done": True}}
        answer = {"ranks": {"a": 1}, "meta": meta, "receivedAt": "T", "count": 1, "synced": True, "reason": None}
        with mock.patch.object(route, "_run_node", fake_run(json.dumps(answer))):
            got = app.app.test_client().get("/api/feature-rank").get_json()
        self.assertEqual(got["meta"], meta)
        self.assertEqual(set(got), {"ranks", "meta", "receivedAt", "count", "synced", "reason"})

    def test_push_maps_a_refused_object_value_to_400(self):
        refused = fake_run('{"ok": false, "error": "feature-rank: done for \\"a\\" must be a boolean"}\n', 1)
        payload, code = route.push({"a": {"rank": 1, "done": "yes"}}, run=refused)
        self.assertEqual((code, payload["ok"]), (400, False))


class EndToEndTest(unittest.TestCase):
    """The real node command, a temporary instances folder."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name) / "instances"          # does not exist yet: the first push must create it
        patcher = mock.patch.dict(os.environ, {"AGENT_MANAGER_INSTANCES_DIR": str(self.dir)})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = app.app.test_client()

    def test_get_when_missing_then_a_valid_push_then_get_then_an_invalid_push_leaves_the_old_file(self):
        got = self.client.get("/api/feature-rank").get_json()
        self.assertEqual((got["synced"], got["reason"], got["ranks"], got["count"]), (False, "missing", {}, 0))

        res = self.client.post("/api/feature-rank", json={"feature-b": 1, "feature-a": 2})
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual((body["ok"], body["count"]), (True, 2))
        self.assertTrue(body["receivedAt"])
        on_disk = (self.dir / "feature-rank.json").read_text()

        got = self.client.get("/api/feature-rank").get_json()
        self.assertEqual((got["synced"], got["reason"], got["ranks"], got["count"], got["receivedAt"]), (True, None, {"feature-b": 1, "feature-a": 2}, 2, body["receivedAt"]))

        for bad in ({"feature-a": "first"}, {}, {"feature-a": 1.5}):
            res = self.client.post("/api/feature-rank", json=bad)
            self.assertEqual(res.status_code, 400, bad)
            self.assertEqual(res.get_json()["ok"], False)
            self.assertTrue(res.get_json()["error"])
        res = self.client.post("/api/feature-rank", data="not json", content_type="application/json")
        self.assertEqual(res.status_code, 400)
        self.assertEqual((self.dir / "feature-rank.json").read_text(), on_disk)

        res = self.client.post("/api/feature-rank", json={"feature-c": 1})                      # the whole ordering is replaced
        self.assertEqual(self.client.get("/api/feature-rank").get_json()["ranks"], {"feature-c": 1})


if __name__ == "__main__":
    unittest.main()
