"""Tests for POST /api/new-task accepting and validating the `replaces` field.

The CLI (src/queue-adhoc-submit.js) is mocked: these tests check the route's own
validation, forwarding of the replaces list, and mapping of the CLI's
`replaces target(s) not found` failure to a 400 that names the rejected id.

Run: python3 -m unittest python.dashboard.test_new_task_replaces -v
"""
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

REGISTRY = [{"label": "other", "repoRoot": "/tmp/other-repo", "pipelineDir": "/tmp/other-repo/pipeline"}]


def _completed(returncode=0, stdout="", stderr=""):
    cp = mock.Mock()
    cp.returncode = returncode
    cp.stdout = stdout
    cp.stderr = stderr
    return cp


class NewTaskReplacesTests(unittest.TestCase):
    def setUp(self):
        self.client = app.app.test_client()

    def _post(self, extra, cp):
        body = {"title": "T", "text": "do it", "repo": "other"}
        body.update(extra)
        with mock.patch("app.read_project_registry", return_value=REGISTRY), \
             mock.patch("app.get_active_repo_root", return_value="/tmp/active"), \
             mock.patch("subprocess.run", return_value=cp) as run:
            resp = self.client.post("/api/new-task", json=body)
        return resp, run

    def test_valid_replaces_is_forwarded_to_cli(self):
        cp = _completed(stdout=json.dumps({"id": "HUB2000", "filePath": "/x/adhoc/HUB2000.md"}) + "\n")
        resp, run = self._post({"replaces": [" HUB1000 "]}, cp)
        self.assertEqual(resp.status_code, 200)
        argv = run.call_args[0][0]
        payload = json.loads(argv[-1])
        self.assertEqual(payload["replaces"], ["HUB1000"])

    def test_unknown_replaces_id_is_rejected_400_naming_the_id(self):
        cp = _completed(returncode=1, stderr="queueAdhocTask: replaces target(s) not found: NOPE9 (searched 9 folder(s))\n")
        resp, _ = self._post({"replaces": ["NOPE9"]}, cp)
        self.assertEqual(resp.status_code, 400)
        self.assertIn("NOPE9", resp.get_data(as_text=True))

    def test_replaces_not_a_list_of_strings_is_rejected_400(self):
        resp, run = self._post({"replaces": "HUB1000"}, _completed())
        self.assertEqual(resp.status_code, 400)
        run.assert_not_called()

    def test_other_cli_failure_is_still_500(self):
        cp = _completed(returncode=1, stderr="some other failure")
        resp, _ = self._post({}, cp)
        self.assertEqual(resp.status_code, 500)


class ReplacesAcceptedTests(unittest.TestCase):
    """Route forwards replaces ids that name done / coordinating / blocked tasks to the CLI, which is the
    component that checks them against the queue folders (src/queue-adhoc-task.js resolveReplaces)."""

    def setUp(self):
        self.client = app.app.test_client()

    def _post_ok(self, replaces):
        cp = _completed(stdout=json.dumps({"id": "HUB3000", "filePath": "/x/adhoc/HUB3000.md"}) + "\n")
        body = {"title": "T", "text": "do it", "repo": "other", "replaces": replaces}
        with mock.patch("app.read_project_registry", return_value=REGISTRY), \
             mock.patch("app.get_active_repo_root", return_value="/tmp/active"), \
             mock.patch("subprocess.run", return_value=cp) as run:
            resp = self.client.post("/api/new-task", json=body)
        return resp, run

    def test_protected_done_replaces_accepted(self):
        resp, run = self._post_ok(["DONE-ONLY-1"])
        self.assertEqual(resp.status_code, 200)
        payload = json.loads(run.call_args[0][0][-1])
        self.assertEqual(payload["replaces"], ["DONE-ONLY-1"])

    def test_replaces_in_coordinating_or_blocked_accepted(self):
        resp, run = self._post_ok(["COORD-1", "BLK-1"])
        self.assertEqual(resp.status_code, 200)
        payload = json.loads(run.call_args[0][0][-1])
        self.assertEqual(payload["replaces"], ["COORD-1", "BLK-1"])


class ReplacedByTests(unittest.TestCase):
    """Reverse lookup behind the 'Replaced by' link (python/dashboard/task_replaced_by.py)."""

    def test_finds_referrers_in_any_state_folder(self):
        from tempfile import TemporaryDirectory
        from task_replaced_by import replaced_by_for
        with TemporaryDirectory() as tmp:
            q = Path(tmp)
            for state, tid in [("done", "R-DONE"), ("coordinating", "R-COORD"), ("blocked", "R-BLK")]:
                (q / state).mkdir(parents=True, exist_ok=True)
                (q / state / f"{tid}.json").write_text(json.dumps({"id": tid, "replaces": ["OLD1"]}))
            (q / "pending").mkdir()
            (q / "pending" / "UNRELATED.json").write_text(json.dumps({"id": "UNRELATED", "replaces": ["OTHER"]}))
            found = replaced_by_for(q, "OLD1")
        self.assertEqual([r["id"] for r in found], ["R-BLK", "R-COORD", "R-DONE"])
        merged = {r["id"]: r["merged"] for r in found}
        self.assertTrue(merged["R-DONE"])
        self.assertFalse(merged["R-COORD"])
        self.assertFalse(merged["R-BLK"])

    def test_missing_queue_dir_gives_empty_list(self):
        from task_replaced_by import replaced_by_for
        self.assertEqual(replaced_by_for(Path("/nonexistent-queue-xyz"), "OLD1"), [])


if __name__ == "__main__":
    unittest.main()
