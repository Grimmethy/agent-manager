"""Route tests for the state-named retire branch of api_task_archive (HUB1354 1/2).

subprocess.run is mocked, the app helpers are replaced by a fake `app` module, and the queue
fixtures live in a temporary directory. The real src/retire-copy-cli.js is never run.
"""
import json
import os
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from routes.task import api_task_archive  # noqa: E402


class _Conflict(Exception):
    pass


def _proc(payload=None, returncode=0, stderr=""):
    out = (json.dumps(payload) + "\n") if payload is not None else ""
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=out, stderr=stderr)


class RetireBranchTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.qdir = self.root / "queue"
        self.qdir.mkdir()
        self.calls = []
        self.cli_calls = []
        self.proc = _proc({"action": "retired", "reason": None, "archivePath": "x"})
        self.lookup_result = ({"id": "T1"}, "review")

        fake = types.ModuleType("app")
        fake.queue_dir = lambda: self.qdir
        fake.get_active_repo_root = lambda: self.root
        fake.SRC_DIR = self.root / "src"
        fake._find_task_record_anywhere = self._lookup
        fake.TaskLookupConflict = _Conflict
        fake._archive_task_file = mock.MagicMock()
        fake._stamp_manual_archive = mock.MagicMock()
        fake.OTHER_STALE_SECONDS = 0
        fake.WORKING_STALE_SECONDS = 0
        fake.instances_dir = lambda: self.root
        fake.parse_hb_timestamp = lambda v: None
        fake.read_json_safe = lambda p: None
        fake.QUEUE_STATES = []
        self._saved_app = sys.modules.get("app")
        sys.modules["app"] = fake

    def tearDown(self):
        if self._saved_app is None:
            sys.modules.pop("app", None)
        else:
            sys.modules["app"] = self._saved_app
        self._tmp.cleanup()

    def _lookup(self, qdir, task_id):
        self.calls.append("lookup")
        if isinstance(self.lookup_result, Exception):
            raise self.lookup_result
        return self.lookup_result

    def _run(self, argv, **kw):
        self.calls.append("cli")
        self.cli_calls.append((argv, kw))
        return self.proc

    def _post(self, body, state="review", task_id="T1"):
        app = Flask(__name__)
        with app.test_request_context("/x", method="POST", json=body):
            with mock.patch("subprocess.run", side_effect=self._run):
                rv = api_task_archive(state, task_id)
            return app.make_response(rv)

    # Criterion 1: CLI runs before the lookup, with a timeout.
    def test_cli_runs_before_lookup_with_timeout(self):
        resp = self._post({"copyState": "review"})
        self.assertEqual(self.calls, ["cli", "lookup"])
        argv, kw = self.cli_calls[0]
        self.assertEqual(kw.get("timeout"), 30)
        self.assertEqual(argv[argv.index("--state") + 1], "review")
        self.assertEqual(resp.status_code, 200)

    # Criterion 2: retired -> 200 with the four keys.
    def test_retired_returns_200_with_shape(self):
        resp = self._post({"copyState": "review"})
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(set(body), {"id", "archived", "retiredCopy", "remaining"})
        self.assertEqual(body["id"], "T1")
        self.assertTrue(body["archived"])
        self.assertEqual(body["retiredCopy"], {"state": "review", "lane": None})
        self.assertEqual(body["remaining"], {"state": "review"})

    # Criterion 3: skip for a copy that exists -> 409, file in place, one history event.
    def test_skip_returns_409_keeps_file_and_records_one_event(self):
        review_dir = self.qdir / "review"
        review_dir.mkdir()
        path = review_dir / "T1.json"
        path.write_text(json.dumps({"id": "T1", "history": []}), encoding="utf-8")
        self.proc = _proc({"action": "skipped", "reason": "is-kept", "archivePath": None})
        resp = self._post({"copyState": "review"})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(resp.get_json()["reason"], "is-kept")
        self.assertTrue(path.is_file())
        events = [h for h in json.loads(path.read_text(encoding="utf-8"))["history"]
                  if h.get("stage") == "retire-skipped"]
        self.assertEqual(len(events), 1)
        self.assertIn("is-kept", events[0]["detail"])
        self.assertNotIn("lookup", self.calls)

    # Criterion 4: no state -> existing lookup and its 409 unchanged, CLI never called.
    def test_no_state_keeps_lookup_and_409(self):
        self.lookup_result = _Conflict("two copies of T1")
        resp = self._post({})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(self.calls, ["lookup"])
        self.assertEqual(self.cli_calls, [])

    def test_no_state_not_found_stays_404_without_cli(self):
        self.lookup_result = (None, None)
        resp = self._post({})
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(self.cli_calls, [])

    # Criterion 5: a retired copy under B does not drop a request naming A; A falls through to the lookup.
    def test_same_id_under_other_state_falls_through_to_lookup(self):
        self.proc = _proc({"action": "skipped", "reason": "lookup-failed", "archivePath": None})
        self.lookup_result = (None, None)
        resp = self._post({"copyState": "review"}, state="review")
        self.assertEqual(self.calls, ["cli", "lookup"])
        argv = self.cli_calls[0][0]
        self.assertIn("review", argv)
        self.assertNotIn("blocked", argv)
        self.assertNotEqual(resp.status_code, 409)
        self.assertEqual(resp.status_code, 404)


if __name__ == "__main__":
    unittest.main()
