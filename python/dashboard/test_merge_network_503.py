"""A git network failure during the merge (GitHub DNS outage, 2026-11-16): the merge route answered a bare 500 with the git text, so a caller could not tell a transient
network error from a real push failure. Pins: each network phrase is a retryable 503 with reason 'network'; any other RuntimeError stays a 500; MergeLockBusy stays a 409.
Every git call is patched, so no test touches a repo or the network.

Run: .venv/bin/python -m unittest python.dashboard.test_merge_network_503 -v
"""
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
from routes import pipeline_1_more as route  # noqa: E402

BRANCH = "agent/adhoc-network-503-probe-1790000000000"


def _context(fetched_at):
    return {"match": {"branch": BRANCH, "title": "Probe", "mainBranch": "main"}, "main_branch": "main", "repo_root": "/tmp/x", "scope": None, "fetchedAt": fetched_at}


class TestNetworkFailureIsARetryable503(unittest.TestCase):
    def setUp(self):
        self.client = __import__("gate_test_support").client(self)
        self._p = [mock.patch.object(app, "get_active_repo_root", return_value="/tmp/x")]
        for p in self._p:
            p.start()

    def tearDown(self):
        mock.patch.stopall()

    def _post(self):
        return self.client.post(f"/api/git/branches/{BRANCH.replace('/', '%2F')}/merge")

    def _merge_raises(self, exc):
        with mock.patch.object(route, "_validate_and_authorize_merge", return_value=_context(time.time())), \
                mock.patch.object(route, "_execute_git_merge", side_effect=exc), \
                mock.patch.object(route, "_apply_post_merge_side_effects") as post:
            res = self._post()
        post.assert_not_called()
        return res

    def test_each_network_phrase_is_a_retryable_503(self):
        phrases = [
            "fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com",
            "fatal: unable to access 'https://github.com/x/y.git/': TEMPORARY FAILURE IN NAME RESOLUTION",
            "fatal: unable to access 'https://github.com/x/y.git/': connection timed out",
            "ssh: connect to host github.com port 22: Connection Refused",
        ]
        for text in phrases:
            with self.subTest(text=text):
                res = self._merge_raises(RuntimeError(text))
                body = res.get_json()
                self.assertEqual(res.status_code, 503)
                self.assertIs(body["succeeded"], False)
                self.assertIs(body["retryable"], True)
                self.assertEqual(body["reason"], "network")
                self.assertEqual(body["detail"], text)

    def test_other_runtime_error_stays_a_500(self):
        res = self._merge_raises(RuntimeError("push rejected"))
        body = res.get_json()
        self.assertEqual(res.status_code, 500)
        self.assertIs(body["succeeded"], False)
        self.assertEqual(body["reason"], "push rejected")
        self.assertNotIn("retryable", body)

    def _check_raises(self, exc):
        with mock.patch.object(route, "_validate_and_authorize_merge", side_effect=exc), \
                mock.patch.object(route, "_execute_git_merge") as merge:
            res = self._post()
        merge.assert_not_called()
        return res

    def test_a_network_failure_while_checking_is_a_retryable_503_and_merges_nothing(self):
        res = self._check_raises(RuntimeError("git fetch failed: Could not resolve host: github.com"))
        self.assertEqual(res.status_code, 503)
        self.assertEqual((res.get_json()["retryable"], res.get_json()["reason"]), (True, "network"))

    def test_another_git_failure_while_checking_is_a_500_with_its_text(self):
        res = self._check_raises(RuntimeError("not a git repository"))
        self.assertEqual((res.status_code, res.get_json()["reason"]), (500, "not a git repository"))

    def test_merge_lock_busy_stays_a_409(self):
        res = self._merge_raises(route.MergeLockBusy("lock held"))
        self.assertEqual(res.status_code, 409)

    def test_helper_matches_only_the_network_phrases(self):
        self.assertTrue(route._is_network_git_error(RuntimeError("Could not resolve host: github.com")))
        self.assertFalse(route._is_network_git_error(RuntimeError("push rejected")))


if __name__ == "__main__":
    unittest.main()
