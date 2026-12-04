import json
import os
import subprocess
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from flask import Flask  # noqa: E402
from routes import failures as failures_mod  # noqa: E402

CAUSE = "example-cause"
ROW = {
    "cause": CAUSE,
    "failureCount": 3,
    "tasksHit": 2,
    "firstFailures": 1,
    "firstFailureAt": None,
    "resolvedCount": 0,
    "carries": {"byHand": 0, "sonnet": 1, "opus": 0},
    "taskIds": ["T-1", "T-2"],
    "examples": [],
    "perDay": {},
}


def _proc(returncode, stdout="", stderr=""):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


class FailuresRoutesTest(unittest.TestCase):
    def setUp(self):
        app = Flask("failures-test", template_folder=os.path.join(HERE, "templates"))
        app.register_blueprint(failures_mod.failures_bp)
        app.config["TESTING"] = True
        self.client = app.test_client()

    def test_get_renders_rows_from_cli(self):
        out = json.dumps({"rows": [ROW], "resolved": {}})
        with mock.patch.object(failures_mod, "_run_cli", return_value=_proc(0, out)):
            resp = self.client.get("/failures")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_data(as_text=True)
        self.assertIn(CAUSE, body)
        self.assertIn("T-1", body)

    def test_get_with_cli_failure_is_502(self):
        with mock.patch.object(failures_mod, "_run_cli", return_value=_proc(1, "", "boom")):
            resp = self.client.get("/failures")
        self.assertEqual(resp.status_code, 502)

    def test_post_cli_exit_2_is_400(self):
        with mock.patch.object(failures_mod, "_run_cli", return_value=_proc(2, '{"error":"unknown failure cause"}')):
            resp = self.client.post(f"/failures/{CAUSE}/resolved", data={"note": "x"})
        self.assertEqual(resp.status_code, 400)

    def test_post_other_failure_is_502(self):
        with mock.patch.object(failures_mod, "_run_cli", return_value=_proc(1, "", "crash")):
            resp = self.client.post(f"/failures/{CAUSE}/resolved", data={"note": "x"})
        self.assertEqual(resp.status_code, 502)

    def test_post_success_redirects_and_sends_fields_on_stdin(self):
        with mock.patch.object(failures_mod, "_run_cli", return_value=_proc(0, '{"ok":true}')) as run:
            resp = self.client.post(f"/failures/{CAUSE}/resolved", data={"note": "fixed", "fixTaskId": "HUB0001"})
        self.assertEqual(resp.status_code, 302)
        args, kwargs = run.call_args
        self.assertEqual(args[0], ["--write-mark", CAUSE])
        self.assertEqual(json.loads(kwargs["stdin_text"]), {"note": "fixed", "fixTaskId": "HUB0001"})


if __name__ == "__main__":
    unittest.main()
