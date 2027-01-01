"""POST /api/critical/clear: an id clears that item, {"all": true} clears every item, and anything else is a 400 that never runs node.

The runner is a fake that keeps the list in a JSON file inside a temporary folder, so no real pipeline state is read or written.

Run: python3 -I -m unittest discover -s python/dashboard/tests -p test_critical_state_route.py -v
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from flask import Flask  # noqa: E402

from routes import critical_state as route  # noqa: E402

NO_TARGET = 'clear needs "id" in the body, or "all": true to clear every item'


class FakeCritical:
    """Stands in for `node src/critical-state.js <command>`; the list lives in a file in a temp folder."""

    def __init__(self, folder, items):
        self.path = Path(folder) / "critical.json"
        self.path.write_text(json.dumps(items))
        self.calls = []
        self.fail = False

    def items(self):
        return json.loads(self.path.read_text())

    def __call__(self, *args):
        self.calls.append(args)
        if self.fail:
            return subprocess.CompletedProcess(["node"], 1, "", "boom")
        items = self.items()
        if args[0] == "status":
            out = {"ok": True, "critical": items[0] if items else None, "items": items, "suggestions": []}
        elif args[0] == "clear":
            if len(args) > 1:
                ident = args[1]
                cleared = next((i for i in items if i["id"] == ident), None)
                rest = [i for i in items if i["id"] != ident]
            else:
                cleared, rest = items, []
            self.path.write_text(json.dumps(rest))
            out = {"ok": True, "cleared": cleared, "remaining": len(rest)}
        else:
            out = {"ok": False, "error": "unknown command"}
        return subprocess.CompletedProcess(["node"], 0, json.dumps(out), "")


class CriticalClearRouteTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fake = FakeCritical(tmp.name, [
            {"type": "task", "id": "task-1", "setAt": "T", "setBy": "operator-ui"},
            {"type": "task", "id": "task-2", "setAt": "T", "setBy": "operator-ui"},
            {"type": "task", "id": "task-3", "setAt": "T", "setBy": "operator-ui"},
        ])
        patcher = mock.patch.object(route, "_run_node", self.fake)
        patcher.start()
        self.addCleanup(patcher.stop)
        flask_app = Flask(__name__)
        flask_app.register_blueprint(route.critical_state_bp)
        self.client = flask_app.test_client()

    def ids(self):
        return [i["id"] for i in self.fake.items()]

    def test_no_id_is_refused_and_the_runner_is_not_called(self):
        res = self.client.post("/api/critical/clear", json={})
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()["error"], NO_TARGET)
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.ids(), ["task-1", "task-2", "task-3"])

    def test_all_true_clears_every_item(self):
        res = self.client.post("/api/critical/clear", json={"all": True})
        self.assertEqual(res.status_code, 200)
        payload = res.get_json()
        self.assertIs(payload["ok"], True)
        self.assertEqual(payload["remaining"], 0)
        self.assertEqual(self.fake.calls, [("clear",)])
        self.assertEqual(self.ids(), [])

    def test_all_must_be_exactly_true(self):
        for body in ({"all": "yes"}, {"all": 1}, {"all": False}):
            res = self.client.post("/api/critical/clear", json=body)
            self.assertEqual(res.status_code, 400, body)
            self.assertEqual(res.get_json()["error"], NO_TARGET, body)
        self.assertEqual(self.fake.calls, [])

    def test_a_named_id_clears_only_that_item(self):
        res = self.client.post("/api/critical/clear", json={"id": "task-1"})
        self.assertEqual(res.status_code, 200)
        payload = res.get_json()
        self.assertIs(payload["ok"], True)
        self.assertEqual(payload["cleared"]["id"], "task-1")
        self.assertEqual(payload["remaining"], 2)
        self.assertEqual(self.fake.calls, [("clear", "task-1")])
        self.assertEqual(self.ids(), ["task-2", "task-3"])

    def test_a_blank_id_is_treated_as_absent(self):
        res = self.client.post("/api/critical/clear", json={"id": "   "})
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()["error"], NO_TARGET)
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.ids(), ["task-1", "task-2", "task-3"])

    def test_a_blank_id_with_all_true_clears_every_item(self):
        res = self.client.post("/api/critical/clear", json={"id": "  ", "all": True})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.fake.calls, [("clear",)])
        self.assertEqual(self.ids(), [])

    def test_a_non_json_body_is_treated_as_empty(self):
        res = self.client.post("/api/critical/clear", data="not json", content_type="application/json")
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()["error"], NO_TARGET)
        self.assertEqual(self.fake.calls, [])

    def test_a_runner_failure_leaves_the_list_unchanged(self):
        self.fake.fail = True
        res = self.client.post("/api/critical/clear", json={"id": "task-1"})
        self.assertEqual(res.status_code, 500)
        self.assertIs(res.get_json()["ok"], False)
        self.assertEqual(self.ids(), ["task-1", "task-2", "task-3"])

    def test_each_clear_is_logged_with_its_mode_and_result(self):
        with self.assertLogs("routes.critical_state", level="INFO") as logs:
            self.client.post("/api/critical/clear", json={"id": "task-1"})
            self.client.post("/api/critical/clear", json={"all": True})
        text = "\n".join(logs.output)
        self.assertIn("mode=id", text)
        self.assertIn("target=task-1", text)
        self.assertIn("mode=all", text)
        self.assertIn("result=ok", text)
        self.assertIn("by=unset", text)


def _proc(out, code=0, err=""):
    return subprocess.CompletedProcess(["node"], code, out, err)


class SetAndClearGuardTest(unittest.TestCase):
    """set_critical and clear with an injected runner, so no node process runs."""

    def test_set_success_with_exit_zero_is_200(self):
        run = mock.Mock(return_value=_proc(json.dumps({"ok": True, "state": {}})))
        payload, code = route.set_critical({"type": "task", "id": "task-9"}, run=run)
        self.assertEqual(code, 200)
        self.assertIs(payload["ok"], True)
        run.assert_called_once_with("set-task", "task-9")

    def test_set_ok_with_nonzero_exit_is_not_200(self):
        run = mock.Mock(return_value=_proc(json.dumps({"ok": True}), code=1, err="boom"))
        _, code = route.set_critical({"type": "task", "id": "task-9"}, run=run)
        self.assertNotEqual(code, 200)

    def test_refused_by_runner_is_409(self):
        run = mock.Mock(return_value=_proc(json.dumps({"ok": False, "refused": True, "error": "full"})))
        payload, code = route.set_critical({"type": "task", "id": "task-9"}, run=run)
        self.assertEqual(code, 409)
        self.assertIs(payload["refused"], True)

    def test_failure_without_refusal_is_400_with_runner_error(self):
        run = mock.Mock(return_value=_proc(json.dumps({"ok": False, "error": "nope"})))
        payload, code = route.set_critical({"type": "task", "id": "task-9"}, run=run)
        self.assertEqual(code, 400)
        self.assertEqual(payload["error"], "nope")

    def test_unusable_body_is_400_and_runner_is_not_called(self):
        run = mock.Mock()
        for body in (None, [], {"type": "bogus", "id": "task-9"}, {"type": "task", "id": ""}, {"type": "task"}):
            _, code = route.set_critical(body, run=run)
            self.assertEqual(code, 400, body)
        run.assert_not_called()

    def test_clear_success_with_exit_zero_is_200(self):
        run = mock.Mock(return_value=_proc(json.dumps({"ok": True, "cleared": None})))
        payload, code = route.clear("task-1", run=run)
        self.assertEqual(code, 200)
        self.assertIs(payload["ok"], True)
        run.assert_called_once_with("clear", "task-1")

    def test_clear_ok_with_nonzero_exit_is_500(self):
        run = mock.Mock(return_value=_proc(json.dumps({"ok": True, "cleared": None}), code=1, err="boom"))
        _, code = route.clear("task-1", run=run)
        self.assertEqual(code, 500)

    def test_clear_not_ok_with_zero_exit_is_500(self):
        run = mock.Mock(return_value=_proc(json.dumps({"ok": False, "error": "nope"})))
        _, code = route.clear("task-1", run=run)
        self.assertEqual(code, 500)

    def test_clear_unparseable_output_is_500(self):
        run = mock.Mock(return_value=_proc("not json", code=0, err=""))
        payload, code = route.clear("task-1", run=run)
        self.assertEqual(code, 500)
        self.assertIs(payload["ok"], False)

    def test_clear_runner_exception_is_500(self):
        run = mock.Mock(side_effect=OSError("node missing"))
        payload, code = route.clear("task-1", run=run)
        self.assertEqual(code, 500)
        self.assertIn("node missing", payload["error"])


if __name__ == "__main__":
    unittest.main()
