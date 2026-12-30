"""Route tests for the unlisted-branch fallback in branch_verdicts.py.

A branch that is not in the cached listing is answered from origin: `git rev-parse origin/<branch>`. If origin has it, the verdict is parked
(200, pending); if the probe fails, the caller gets the 404 'not a currently-listed' reason; a claimed sha that is not origin's head is a 409;
and a pending-file write failure is a 500 with the real cause. The batch route follows the same rules per item.

Run: .venv/bin/python -m pytest -q -rfE python/dashboard/tests/test_branch_verdicts_unfetched.py
"""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

from gate_test_support import BRANCH, SHA, EdgeBase  # noqa: E402

NOT_LISTED = "not a currently-listed, pushed-but-unmerged agent/* branch"
ABSENT = "agent/adhoc-gate-probe-absent-1790000000001"
SINGLE_URL = f"/api/git/branches/{BRANCH}/verdict"
BATCH_URL = "/api/git/branches/verdicts"
BODY = {"verdict": "merge", "reasons": ["ok"], "source": "manual"}
STALE = "b" * 40


class UnlistedBranchFallback(EdgeBase):
    def setUp(self):
        super().setUp()
        # The branch is not in the cached listing; the origin probe (EdgeBase.fake_git, self.head) decides.
        self._patch("app.list_unmerged_branches", return_value=[])
        self._patch("branch_projects.resolve_scope", return_value=None)
        self._patch("branch_projects.scan_status", return_value=None)
        self.store = self._patch("branch_verdicts_pending.store_pending_verdict")

    def _patch(self, target, **kw):
        p = mock.patch(target, **kw)
        m = p.start()
        self.addCleanup(p.stop)
        return m

    # --- single route: /api/git/branches/<branch>/verdict ---

    def test_single_origin_has_branch_parks_a_pending_verdict(self):
        resp = self.client.post(SINGLE_URL, json=BODY)
        self.assertEqual(resp.status_code, 200)
        payload = resp.get_json()
        self.assertTrue(payload["succeeded"])
        self.assertTrue(payload["pending"])
        self.assertFalse(payload["recorded"])
        self.assertEqual(payload["headSha"], SHA)
        self.assertEqual(self.store.call_count, 1)
        self.assertEqual(self.store.call_args.args[1:4], (BRANCH, SHA, "merge"))

    def test_single_probe_asks_origin_for_the_branch_ref(self):
        self.client.post(SINGLE_URL, json=BODY)
        self.assertIn(["rev-parse", "--verify", f"origin/{BRANCH}"], self.git_calls)

    def test_single_origin_without_the_branch_is_404_and_nothing_is_parked(self):
        self.head = None  # the probe fails: origin has no such ref
        resp = self.client.post(SINGLE_URL, json=BODY)
        self.assertEqual(resp.status_code, 404)
        self.assertIn(NOT_LISTED, resp.get_data(as_text=True))
        self.store.assert_not_called()

    def test_single_claimed_sha_not_origin_head_is_409_and_nothing_is_parked(self):
        resp = self.client.post(SINGLE_URL, json={**BODY, "sha": STALE})
        self.assertEqual(resp.status_code, 409)
        payload = resp.get_json()
        self.assertFalse(payload["succeeded"])
        self.assertEqual(payload["headSha"], SHA)
        self.store.assert_not_called()

    def test_single_store_write_failure_is_500_with_the_real_cause(self):
        self.store.side_effect = OSError(28, "No space left on device")
        resp = self.client.post(SINGLE_URL, json=BODY)
        self.assertEqual(resp.status_code, 500)
        reason = resp.get_json()["reason"]
        self.assertIn("could not write the pending verdict", reason)
        self.assertIn("No space left on device", reason)
        self.assertNotIn(NOT_LISTED, reason)

    # --- batch route: /api/git/branches/verdicts ---

    def test_batch_branch_origin_has_is_parked_and_branch_it_lacks_is_not_listed(self):
        def per_branch_git(args, cwd, timeout=30):
            self.git_calls.append(list(args))
            if args[0] == "rev-parse":
                if args[-1] == f"origin/{BRANCH}":
                    return SHA + "\n"
                raise RuntimeError("git rev-parse failed: unknown revision")
            return ""

        with mock.patch("app._run_git", side_effect=per_branch_git):
            resp = self.client.post(BATCH_URL, json={"verdicts": [{"branch": BRANCH, **BODY}, {"branch": ABSENT, **BODY}]})

        self.assertEqual(resp.status_code, 200)
        have, lack = resp.get_json()["results"]
        self.assertTrue(have["succeeded"])
        self.assertFalse(lack["succeeded"])
        self.assertEqual(lack["reason"], f"'{ABSENT}' is {NOT_LISTED}")
        self.assertEqual(self.store.call_count, 1)
        self.assertEqual(self.store.call_args.args[1], BRANCH)

    def test_batch_store_write_failure_is_reported_as_the_real_cause(self):
        self.store.side_effect = OSError(28, "No space left on device")
        resp = self.client.post(BATCH_URL, json={"verdicts": [{"branch": BRANCH, **BODY}]})
        self.assertEqual(resp.status_code, 200)
        result = resp.get_json()["results"][0]
        self.assertFalse(result["succeeded"])
        self.assertIn("could not write the pending verdict", result["reason"])
        self.assertIn("No space left on device", result["reason"])
        self.assertNotIn(NOT_LISTED, result["reason"])


if __name__ == "__main__":
    unittest.main()
