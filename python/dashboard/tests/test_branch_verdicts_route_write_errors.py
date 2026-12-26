"""Route tests: a pending-verdict WRITE failure (OSError) must not be reported as the 'not a currently-listed' 404.

Both the single and batch verdict routes park a verdict for a branch that exists on origin but is not listed. If the pending-file write
raises OSError (full disk, permissions on the queue dir), the caller must see that real cause, not a listing refusal. A branch absent
from origin must still get the 404.

Run: python3 -m unittest python/dashboard/tests/test_branch_verdicts_route_write_errors.py
"""
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

from gate_test_support import BRANCH, EdgeBase  # noqa: E402

NOT_LISTED = "not a currently-listed, pushed-but-unmerged agent/* branch"
SINGLE_URL = f"/api/git/branches/{BRANCH}/verdict"
BATCH_URL = "/api/git/branches/verdicts"
BODY = {"verdict": "merge", "reasons": ["ok"], "source": "manual"}


class BranchVerdictWriteErrorRoutes(EdgeBase):
    def setUp(self):
        super().setUp()
        # Branch is not in the listing; the origin probe decides (self.head set = exists on origin).
        for p in (mock.patch("app.list_unmerged_branches", return_value=[]),
                  mock.patch("branch_projects.resolve_scope", return_value=None),
                  mock.patch("branch_projects.scan_status", return_value=None)):
            p.start()
            self.addCleanup(p.stop)

    def _disk_full(self):
        return mock.patch("branch_verdicts_pending.store_pending_verdict", side_effect=OSError(28, "No space left on device"))

    def test_single_route_write_failure_is_not_the_404(self):
        with self._disk_full():
            resp = self.client.post(SINGLE_URL, json=BODY)
        self.assertNotEqual(resp.status_code, 404)
        self.assertEqual(resp.status_code, 500)
        payload = resp.get_json()
        self.assertNotIn(NOT_LISTED, json.dumps(payload))
        self.assertIn("could not write the pending verdict", payload["reason"])
        self.assertIn("No space left on device", payload["reason"])

    def test_batch_route_write_failure_is_not_the_not_listed_reason(self):
        with self._disk_full():
            resp = self.client.post(BATCH_URL, json={"verdicts": [{"branch": BRANCH, **BODY}]})
        self.assertEqual(resp.status_code, 200)
        result = resp.get_json()["results"][0]
        self.assertFalse(result["succeeded"])
        self.assertEqual(result["status"], 500)
        self.assertNotIn(NOT_LISTED, result["reason"])
        self.assertIn("could not write the pending verdict", result["reason"])
        self.assertIn("No space left on device", result["reason"])

    def test_single_route_branch_absent_from_origin_still_404s(self):
        self.head = None  # origin has no such ref
        resp = self.client.post(SINGLE_URL, json=BODY)
        self.assertEqual(resp.status_code, 404)
        self.assertIn(NOT_LISTED, resp.get_data(as_text=True))

    def test_batch_route_branch_absent_from_origin_still_not_listed(self):
        self.head = None
        resp = self.client.post(BATCH_URL, json={"verdicts": [{"branch": BRANCH, **BODY}]})
        self.assertEqual(resp.status_code, 200)
        result = resp.get_json()["results"][0]
        self.assertFalse(result["succeeded"])
        self.assertEqual(result["reason"], f"'{BRANCH}' is {NOT_LISTED}")


if __name__ == "__main__":
    unittest.main()
