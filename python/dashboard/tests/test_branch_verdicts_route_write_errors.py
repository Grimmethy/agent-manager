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

    # Each test below covers one route branch the four tests above never reach. Each is a mock-only check (store_pending_verdict is patched).

    def test_single_route_non_object_body_is_400_and_not_stored(self):
        # Branch: the isinstance(body, dict) guard in the single route.
        with mock.patch("branch_verdicts_pending.store_pending_verdict") as store:
            resp = self.client.post(SINGLE_URL, json=[BODY])
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.get_json()["reason"], "body must be a JSON object")
        store.assert_not_called()

    def test_single_route_invalid_verdict_is_400_and_not_stored(self):
        # Branch: bv.validate_verdict_body error return in the single route, before the pending path.
        with mock.patch("branch_verdicts_pending.store_pending_verdict") as store:
            resp = self.client.post(SINGLE_URL, json={**BODY, "verdict": "bogus"})
        self.assertEqual(resp.status_code, 400)
        self.assertFalse(resp.get_json()["succeeded"])
        self.assertTrue(resp.get_json()["reason"])
        store.assert_not_called()

    def test_single_route_unknown_project_is_404_and_not_stored(self):
        # Branch: LookupError from branch_projects.resolve_scope maps to a 404 (no fallback to the active project).
        with mock.patch("branch_projects.resolve_scope", side_effect=LookupError("unknown project")), \
                mock.patch("branch_verdicts_pending.store_pending_verdict") as store:
            resp = self.client.post(SINGLE_URL + "?project=nope", json=BODY)
        self.assertEqual(resp.status_code, 404)
        store.assert_not_called()

    def test_single_route_stale_claimed_sha_on_origin_is_409_and_not_stored(self):
        # Branch: origin probe finds a head that differs from the claimed sha -> 409 with headSha; nothing parked.
        self.head = "b" * 40
        with mock.patch("branch_verdicts_pending.store_pending_verdict") as store:
            resp = self.client.post(SINGLE_URL, json={**BODY, "sha": "c" * 40})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(resp.get_json()["headSha"], "b" * 40)
        store.assert_not_called()

    def test_single_route_listed_head_mismatch_reprobes_origin_and_parks(self):
        # Branch: a claimed sha that differs from the listed headSha drops the listed match and answers from origin's head.
        # Origin matches the claim, so the verdict is parked (200), not refused (409).
        self.head = "e" * 40
        listed = [{"branch": BRANCH, "headSha": "d" * 40}]
        with mock.patch("app.list_unmerged_branches", return_value=listed), \
                mock.patch("branch_verdicts_pending.store_pending_verdict") as store:
            resp = self.client.post(SINGLE_URL, json={**BODY, "sha": "e" * 40})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["pending"])
        store.assert_called_once()

    def test_batch_route_stale_claimed_sha_on_origin_is_per_item_409_and_not_stored(self):
        # Branch: batch origin probe with a claimed sha that differs from origin's head -> per-item refusal; nothing parked.
        self.head = "b" * 40
        with mock.patch("branch_verdicts_pending.store_pending_verdict") as store:
            resp = self.client.post(BATCH_URL, json={"verdicts": [{"branch": BRANCH, **BODY, "sha": "c" * 40}]})
        self.assertEqual(resp.status_code, 200)
        result = resp.get_json()["results"][0]
        self.assertFalse(result["succeeded"])
        self.assertEqual(result["headSha"], "b" * 40)
        store.assert_not_called()


if __name__ == "__main__":
    unittest.main()
