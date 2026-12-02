"""Tests for GET/POST /api/critical and POST /api/critical/clear (routes/critical_state.py). The pure functions use an injected runner; the end-to-end
tests run the real `node src/critical-state.js` against a temporary instances folder (AGENT_MANAGER_INSTANCES_DIR), so the real slot is never read or written.

Run: .venv/bin/python -m unittest python.dashboard.test_critical_state_routes -v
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
from routes import critical_state as route  # noqa: E402


def fake_run(stdout="", returncode=0, stderr="", seen=None):
    def run(*args):
        if seen is not None:
            seen.append(args)
        return subprocess.CompletedProcess(["node"], returncode, stdout, stderr)
    return run


class PureTest(unittest.TestCase):
    def test_set_refuses_an_unusable_body_without_running_node(self):
        seen = []
        for body in (None, [1], {"type": "hub", "id": "x"}, {"type": "task"}, {"type": "task", "id": "  "}, {"type": "feature", "id": 5}):
            payload, code = route.set_critical(body, run=fake_run(seen=seen))
            self.assertEqual((code, payload["ok"]), (400, False), body)
        self.assertEqual(seen, [])

    def test_set_passes_the_right_command_and_maps_ok_refused_and_errors(self):
        seen = []
        ok = {"ok": True, "state": {"type": "task", "id": "t1", "setAt": "T", "setBy": "owner"}}
        self.assertEqual(route.set_critical({"type": "task", "id": " t1 ", "by": "owner"}, run=fake_run(json.dumps(ok), seen=seen)), (ok, 200))
        route.set_critical({"type": "feature", "id": "feature-a"}, run=fake_run(json.dumps(ok), seen=seen))
        self.assertEqual(seen, [("set-task", "t1", "--by", "owner"), ("set-feature", "feature-a")])
        refused = {"ok": False, "refused": True, "current": {"type": "feature", "id": "feature-a"}, "error": "refused: feature feature-a (...) is critical."}
        self.assertEqual(route.set_critical({"type": "task", "id": "t2"}, run=fake_run(json.dumps(refused), 3)), (refused, 409))
        bad = {"ok": False, "refused": False, "error": "critical: a task id is needed"}
        payload, code = route.set_critical({"type": "task", "id": "../x"}, run=fake_run(json.dumps(bad), 2))
        self.assertEqual((code, payload["error"]), (400, "critical: a task id is needed"))
        self.assertEqual(route.set_critical({"type": "task", "id": "t1"}, run=fake_run("", 1, "boom"))[1], 500)

        def missing(*_a):
            raise FileNotFoundError("node")
        self.assertEqual(route.set_critical({"type": "task", "id": "t1"}, run=missing)[1], 500)

    def test_status_and_clear_pass_the_answer_through_and_a_broken_command_is_a_500(self):
        self.assertEqual(route.status(run=fake_run('{"ok": true, "critical": null}')), ({"ok": True, "critical": None}, 200))
        self.assertEqual(route.status(run=fake_run("", 1, "boom"))[1], 500)
        self.assertEqual(route.clear(run=fake_run('{"ok": true, "cleared": null}')), ({"ok": True, "cleared": None}, 200))
        self.assertEqual(route.clear(run=fake_run("not json"))[1], 500)


class EndToEndTest(unittest.TestCase):
    """The real node command, a temporary instances folder."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name) / "instances"          # does not exist yet: the first set must create it
        patcher = mock.patch.dict(os.environ, {"AGENT_MANAGER_INSTANCES_DIR": str(self.dir)})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = app.app.test_client()

    def test_empty_then_set_then_a_second_is_409_with_the_reason_then_clear(self):
        self.assertEqual(self.client.get("/api/critical").get_json(), {"ok": True, "critical": None})
        res = self.client.post("/api/critical", json={"type": "feature", "id": "feature-a", "by": "owner"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual((res.get_json()["state"]["type"], res.get_json()["state"]["id"], res.get_json()["state"]["setBy"]), ("feature", "feature-a", "owner"))
        self.assertTrue((self.dir / "critical-state.json").exists())
        second = self.client.post("/api/critical", json={"type": "task", "id": "adhoc-x-1796000000001"})
        self.assertEqual(second.status_code, 409)
        self.assertIn("feature feature-a", second.get_json()["error"])
        self.assertIn("clear it first", second.get_json()["error"])
        self.assertEqual(self.client.get("/api/critical").get_json()["critical"]["id"], "feature-a")
        self.assertEqual(self.client.post("/api/critical", json={"type": "feature", "id": "feature-a"}).status_code, 200, "the same thing again is fine")
        cleared = self.client.post("/api/critical/clear").get_json()
        self.assertEqual(cleared["cleared"]["id"], "feature-a")
        self.assertEqual(self.client.get("/api/critical").get_json()["critical"], None)
        self.assertEqual(self.client.post("/api/critical", json={"type": "task", "id": "adhoc-x-1796000000001"}).status_code, 200)

    def test_dashboard_clear_writes_one_ledger_line_with_by_dashboard(self):
        self.client.post("/api/critical", json={"type": "feature", "id": "feature-a"})
        res = self.client.post("/api/critical/clear")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(set(body.keys()), {"ok", "cleared"})
        self.assertEqual(body["cleared"]["id"], "feature-a")
        rows = [json.loads(line) for line in (self.dir / "slot-ledger.jsonl").read_text().splitlines() if line.strip()]
        clears = [row for row in rows if row.get("outcome") == "clear"]
        self.assertEqual(len(clears), 1)
        self.assertEqual(clears[0]["by"], "dashboard")

    def test_a_bad_body_is_400_and_writes_nothing(self):
        self.assertEqual(self.client.post("/api/critical", json={"type": "task", "id": "has space"}).status_code, 400)
        self.assertEqual(self.client.post("/api/critical", json={"id": "x"}).status_code, 400)
        self.assertFalse((self.dir / "critical-state.json").exists())


if __name__ == "__main__":
    unittest.main()
