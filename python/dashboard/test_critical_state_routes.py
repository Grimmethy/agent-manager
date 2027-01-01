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
        self.assertEqual(route.status(run=fake_run('{"ok": true, "critical": null}')), ({"ok": True, "critical": None, "items": [], "suggestions": []}, 200))
        full = {"ok": True, "critical": {"type": "task", "id": "t1"}, "items": [{"type": "task", "id": "t1"}], "suggestions": [{"type": "feature", "id": "f"}]}
        self.assertEqual(route.status(run=fake_run(json.dumps(full))), (full, 200))
        self.assertEqual(route.status(run=fake_run("", 1, "boom"))[1], 500)
        self.assertEqual(route.clear(None, run=fake_run('{"ok": true, "cleared": null}')), ({"ok": True, "cleared": None}, 200))
        self.assertEqual(route.clear(None, run=fake_run("not json"))[1], 500)

    def test_status_with_a_non_zero_exit_and_valid_json_is_a_500(self):
        seen = []
        payload, code = route.status(run=fake_run('{"ok": true, "critical": null}', 1, "", seen=seen))
        self.assertEqual(code, 500)
        self.assertEqual(seen, [("status",)])

    def test_clear_with_ok_that_is_not_true_is_a_500(self):
        payload, code = route.clear(None, run=fake_run('{"ok": "yes", "cleared": null}', 0))
        self.assertEqual(code, 500)

    def test_api_clear_refuses_an_all_that_is_not_true_with_no_target_and_runs_nothing(self):
        client = app.app.test_client()
        for value in ("true", 1):
            with self.subTest(all=value):
                seen = []
                with mock.patch.object(route, "_run_node", fake_run(seen=seen)):
                    res = client.post("/api/critical/clear", json={"all": value})
                self.assertEqual(res.status_code, 400)
                self.assertEqual(res.get_json()["error"], route.NO_TARGET)
                self.assertEqual(seen, [])

    def test_api_clear_refuses_an_id_with_extra_characters_as_400_and_runs_nothing(self):
        client = app.app.test_client()
        for ident in ("adhoc-x-1 extra", "adhoc-x-1;rm", "adhoc-x-1 --all"):
            with self.subTest(id=ident):
                seen = []
                with mock.patch.object(route, "_run_node", fake_run(seen=seen)):
                    res = client.post("/api/critical/clear", json={"id": ident})
                self.assertEqual(res.status_code, 400)
                self.assertEqual(seen, [])


class EndToEndTest(unittest.TestCase):
    """The real node command, a temporary instances folder."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name) / "instances"          # does not exist yet: the first set must create it
        patcher = mock.patch.dict(os.environ, {"AGENT_MANAGER_INSTANCES_DIR": str(self.dir), "AGENT_MANAGER_PIPELINE_DIR": tmp.name})
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("AGENT_MANAGER_CRITICAL_STATE_DIR", None)  # never the real machine-wide slot (restored by patcher.stop)
        self.client = app.app.test_client()

    def test_the_owner_adds_up_to_five_a_sixth_and_a_non_owner_are_409_with_the_reason_then_clear(self):
        def post(kind, ident, by="operator-ui"):
            return self.client.post("/api/critical", json={"type": kind, "id": ident, "by": by})

        self.assertEqual(self.client.get("/api/critical").get_json(), {"ok": True, "critical": None, "items": [], "suggestions": []})
        res = post("feature", "feature-a")
        self.assertEqual(res.status_code, 200)
        self.assertEqual((res.get_json()["state"]["type"], res.get_json()["state"]["id"], res.get_json()["state"]["setBy"]), ("feature", "feature-a", "operator-ui"))
        self.assertTrue((self.dir / "critical-state.json").exists())
        other = post("task", "adhoc-x-1796000000001", by="a session")
        self.assertEqual(other.status_code, 409)
        self.assertIn("recorded as a suggestion", other.get_json()["error"])
        for n in range(2, 6):
            self.assertEqual(post("task", f"adhoc-x-{n}").status_code, 200)
        sixth = post("task", "adhoc-x-6")
        self.assertEqual(sixth.status_code, 409)
        self.assertIn("feature feature-a", sixth.get_json()["error"])
        self.assertIn("adhoc-x-5", sixth.get_json()["error"])
        status = self.client.get("/api/critical").get_json()
        self.assertEqual(status["critical"]["id"], "feature-a")
        self.assertEqual([i["id"] for i in status["items"]], ["feature-a", "adhoc-x-2", "adhoc-x-3", "adhoc-x-4", "adhoc-x-5"])
        self.assertEqual(status["critical"], status["items"][0])
        self.assertEqual([s["id"] for s in status["suggestions"]], ["adhoc-x-1796000000001"])
        self.assertEqual(post("feature", "feature-a").status_code, 200, "the same thing again is fine")
        cleared = self.client.post("/api/critical/clear", json={"all": True}).get_json()
        self.assertEqual(cleared["cleared"]["id"], "feature-a")
        self.assertEqual(self.client.get("/api/critical").get_json()["critical"], None)
        self.assertEqual(post("task", "adhoc-x-6").status_code, 200)

    def test_a_bad_body_is_400_and_writes_nothing(self):
        self.assertEqual(self.client.post("/api/critical", json={"type": "task", "id": "has space"}).status_code, 400)
        self.assertEqual(self.client.post("/api/critical", json={"id": "x"}).status_code, 400)
        self.assertFalse((self.dir / "critical-state.json").exists())

    def test_get_returns_items_and_suggestions_lists(self):
        """GET /api/critical returns items and suggestions even when empty."""
        res = self.client.get("/api/critical")
        self.assertEqual(res.status_code, 200)
        data = res.get_json()
        self.assertEqual(data["ok"], True)
        self.assertEqual(data["critical"], None)
        self.assertEqual(data["items"], [])
        self.assertEqual(data["suggestions"], [])

    def test_clear_by_named_id_removes_only_that_item(self):
        """Clearing a named id removes only that item, leaving others."""
        def post(kind, ident):
            return self.client.post("/api/critical", json={"type": kind, "id": ident, "by": "operator-ui"})

        post("task", "task-a")
        post("task", "task-b")
        post("task", "task-c")

        status_before = self.client.get("/api/critical").get_json()
        self.assertEqual([i["id"] for i in status_before["items"]], ["task-a", "task-b", "task-c"])

        clear_res = self.client.post("/api/critical/clear", json={"id": "task-b"})
        self.assertEqual(clear_res.status_code, 200)
        self.assertEqual(clear_res.get_json()["cleared"]["id"], "task-b")

        status_after = self.client.get("/api/critical").get_json()
        self.assertEqual([i["id"] for i in status_after["items"]], ["task-a", "task-c"])
        self.assertEqual(status_after["critical"]["id"], "task-a")

    def test_clear_unknown_id_returns_ok_with_null(self):
        """Clearing an id not on the list returns ok with cleared null (no error)."""
        clear_res = self.client.post("/api/critical/clear", json={"id": "nonexistent-task"})
        self.assertEqual(clear_res.status_code, 200)
        data = clear_res.get_json()
        self.assertEqual(data["ok"], True)
        self.assertEqual(data["cleared"], None)

    def test_clear_without_id_returns_400(self):
        """Clear without an id returns 400 (id is required)."""
        res = self.client.post("/api/critical/clear", json={})
        self.assertEqual(res.status_code, 400)
        self.assertFalse(res.get_json()["ok"])

        res = self.client.post("/api/critical/clear", json={"id": ""})
        self.assertEqual(res.status_code, 400)

        res = self.client.post("/api/critical/clear")
        self.assertEqual(res.status_code, 400)

        self.client.post("/api/critical", json={"type": "feature", "id": "feature-a", "by": "operator-ui"})
        res = self.client.post("/api/critical/clear", json={})
        self.assertEqual(res.status_code, 400)
        self.assertEqual(self.client.get("/api/critical").get_json()["critical"]["id"], "feature-a")


if __name__ == "__main__":
    unittest.main()
