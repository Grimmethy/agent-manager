"""A merge POSTed while the apply lock is held is queued (202) and runs by itself when the lock is released.

Every git call is a counting stub; a real subprocess call fails the test.

Run: python3 -m unittest python/dashboard/tests/test_merge_waits_for_apply.py  (or from python/dashboard: python3 -m unittest tests.test_merge_waits_for_apply)
"""
import fcntl
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

try:
    import flask  # noqa: F401
    HAS_FLASK = True
except ImportError:
    HAS_FLASK = False

if HAS_FLASK:
    import app  # noqa: E402
    import branch_projects  # noqa: E402
    import branch_removals  # noqa: E402
    import gate_test_support  # noqa: E402
    import routes.pipeline_1_more as pm  # noqa: E402

BRANCH = "agent/waits-for-apply-1"
URL = f"/api/git/branches/{BRANCH.replace('/', '%2F')}/merge"


@unittest.skipUnless(HAS_FLASK, "flask is not importable: the merge route needs it")
class MergeWaitsForApply(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        env = mock.patch.dict(os.environ, {"AGENT_MANAGER_LOCK_DIR": str(self.tmp)})
        env.start()
        self.addCleanup(env.stop)
        self.git_calls = []
        self.merge_calls = 0

        def fake_git(args, *a, **k):
            self.git_calls.append(list(args))
            if args[0] == "merge":
                self.merge_calls += 1
            return ""

        def no_real_subprocess(*a, **k):
            raise AssertionError(f"real subprocess call: {a!r}")

        context = {
            "repo_root": self.tmp, "main_branch": "main", "fetchedAt": time.time(),
            "match": {"branch": BRANCH, "title": "waits"},
        }
        patches = [
            mock.patch("subprocess.run", side_effect=no_real_subprocess),
            mock.patch.object(app, "get_active_repo_root", return_value=str(self.tmp)),
            mock.patch.object(app, "_run_git", side_effect=fake_git),
            mock.patch.object(app, "queue_dir", return_value=self.tmp),
            mock.patch.object(branch_projects, "resolve_scope", return_value=None),
            mock.patch.object(branch_removals, "snapshot_branch", return_value={}),
            mock.patch.object(branch_removals, "record_branch_removal", return_value=None),
            mock.patch.object(pm, "_validate_and_authorize_merge", return_value=context),
            mock.patch.object(pm, "_apply_post_merge_side_effects", return_value={"synced": True}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.client = gate_test_support.client(self)

    def _hold_lock(self):
        fd = open(self.tmp / "apply-task.lock", "w")
        fcntl.flock(fd, fcntl.LOCK_EX)
        return fd

    def _wait_status(self, merge_id, want, seconds=10):
        deadline = time.time() + seconds
        body = None
        while time.time() < deadline:
            body = self.client.get(f"/api/git/merge-status/{merge_id}").get_json()
            if body["status"] == want:
                return body
            time.sleep(0.02)
        self.fail(f"status never reached {want}: {body}")

    def test_busy_lock_is_queued_then_merges_after_release_without_a_second_post(self):
        fd = self._hold_lock()
        released = False
        try:
            res = self.client.post(URL, json={})
            self.assertEqual(res.status_code, 202, res.get_data(as_text=True))
            body = res.get_json()
            self.assertEqual(body["status"], "queued")
            self.assertIsInstance(body["merge_id"], str)
            merge_id = body["merge_id"]
            waiting = self._wait_status(merge_id, "waiting-for-apply")
            self.assertIn("waiting_since", waiting)
            self.assertEqual(self.git_calls, [])
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            fd.close()
            released = True
        self.assertTrue(released)
        done = self._wait_status(merge_id, "done")
        self.assertNotIn("waiting_since", done)
        self.assertEqual(self.merge_calls, 1)
        self.assertEqual(sum(1 for c in self.git_calls if c[0] == "checkout"), 1)
        self.assertEqual(sum(1 for c in self.git_calls if c[:2] == ["push", "origin"] and "--delete" not in c), 1)

    def _record(self):
        path = self.tmp / "done" / f"{BRANCH.removeprefix('agent/')}.json"
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps({"id": path.stem, "history": []}))
        return path

    def _queued_merge(self):
        fd = self._hold_lock()
        try:
            res = self.client.post(URL, json={})
            self.assertEqual(res.status_code, 202, res.get_data(as_text=True))
            self._wait_status(res.get_json()["merge_id"], "waiting-for-apply")
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            fd.close()
        return self._wait_status(res.get_json()["merge_id"], "done")

    def test_a_queued_merge_marks_the_task_record_as_merged(self):
        path = self._record()
        self._queued_merge()
        record = json.loads(path.read_text())
        self.assertTrue(record.get("mergedAt"))
        self.assertEqual(record["terminalDisposition"], "merged")
        self.assertEqual([h["stage"] for h in record["history"]], ["merged"])

    def test_a_failing_checkout_sync_does_not_stop_the_mark(self):
        path = self._record()
        with mock.patch.object(pm, "_apply_post_merge_side_effects", side_effect=ValueError("sync broke")):
            self._queued_merge()
        self.assertTrue(json.loads(path.read_text()).get("mergedAt"))

    def test_free_lock_merges_synchronously_not_202(self):
        res = self.client.post(URL, json={})
        self.assertNotEqual(res.status_code, 202, res.get_data(as_text=True))
        self.assertEqual(self.merge_calls, 1)

    def test_unknown_merge_id_is_404(self):
        res = self.client.get("/api/git/merge-status/does-not-exist")
        self.assertEqual(res.status_code, 404)


if __name__ == "__main__":
    unittest.main()
