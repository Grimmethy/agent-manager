"""A merge verdict may not silently replace a standing needs-work or hold on the same commit.

Route tests through app.test_client(). The queue dir is a temporary directory, never the real queue file.
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

import app as dash_app
import branch_verdicts as bv
import branch_verdicts_pending as bvp

BRANCH = "agent/supersede-test"
SHA1 = "1" * 40
SHA2 = "2" * 40
URL = f"/api/git/branches/{BRANCH}/verdict"


class VerdictSupersedeRouteTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = os.path.join(tmp.name, "repo")
        self.qdir = os.path.join(tmp.name, "pipeline", "queue")
        os.makedirs(self.repo)
        os.makedirs(self.qdir)
        self.listing = [{"branch": BRANCH, "headSha": SHA1, "mainBranch": "master"}]
        hub = mock.Mock()
        hub.hub_for_branch = lambda *a, **k: None
        self._start(mock.patch("app.get_active_repo_root", return_value=self.repo))
        self._start(mock.patch("app.queue_dir", return_value=self.qdir))
        self._start(mock.patch("app.list_unmerged_branches", side_effect=lambda force=False, stale_ok=False: self.listing))
        self._start(mock.patch("app._run_git", return_value=""))
        self._start(mock.patch("app._invalidate_branch_cache"))
        self._start(mock.patch("app.get_hub_data_provider", return_value=hub))
        self._start(mock.patch("branch_projects.resolve_scope", return_value=None))
        self.write_log = self._start(mock.patch("branch_verdicts.write_task_log"))
        self.client = dash_app.app.test_client()

    def _start(self, patcher):
        mocked = patcher.start()
        self.addCleanup(patcher.stop)
        return mocked

    def _seed(self, verdict, source, sha=SHA1):
        rec, written = bv.record_verdict(self.qdir, BRANCH, sha, verdict, ["defect: wrong branch"], source)
        self.assertTrue(written)
        return rec

    def _stored(self, sha=SHA1):
        return bv.load_verdicts(self.qdir)[BRANCH][sha]

    def _post(self, body):
        return self.client.post(URL, json=body)

    def test_merge_over_needs_work_is_refused_and_stored_verdict_kept(self):
        rec = self._seed("needs-work", "chat")
        resp = self._post({"verdict": "merge", "reasons": ["looks fine"], "source": "chat", "sha": SHA1})
        self.assertEqual(resp.status_code, 409)
        data = resp.get_json()
        self.assertEqual(data["current"]["verifiedAt"], rec["verifiedAt"])
        self.assertEqual(data["current"]["source"], "chat")
        self.assertIn(rec["verifiedAt"], data["reason"])
        self.assertIn("defect: wrong branch", data["current"]["reasons"])
        self.assertEqual(self._stored()["verdict"], "needs-work")
        self.assertFalse(self.write_log.called)

    def test_merge_with_named_time_and_reason_replaces_and_history_names_both(self):
        rec = self._seed("needs-work", "chat")
        resp = self._post({"verdict": "merge", "reasons": ["fixed"], "source": "chat", "sha": SHA1,
                           "replaces_time": rec["verifiedAt"], "supersede_reason": "defect fixed in a later commit"})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["written"])
        self.assertEqual(self._stored()["verdict"], "merge")
        history = " ".join(self.write_log.call_args[0][5])
        self.assertIn(rec["verifiedAt"], history)
        self.assertIn("defect fixed in a later commit", history)

    def test_wrong_replaces_time_is_refused(self):
        self._seed("needs-work", "chat")
        resp = self._post({"verdict": "merge", "reasons": ["fixed"], "source": "chat", "sha": SHA1,
                           "replaces_time": "1999-01-01T00:00:00Z", "supersede_reason": "fixed"})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(self._stored()["verdict"], "needs-work")

    def test_worker_merge_over_chat_needs_work_is_refused(self):
        self._seed("needs-work", "chat")
        resp = self._post({"verdict": "merge", "reasons": ["tests pass"], "source": "worker", "sha": SHA1})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(self._stored()["verdict"], "needs-work")

    def _merge_over_automatic_hold(self, automatic):
        self._seed("hold", automatic)
        resp = self._post({"verdict": "merge", "reasons": ["read and fine"], "source": "chat", "sha": SHA1})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["written"])
        self.assertEqual(self._stored()["verdict"], "merge")

    def test_person_merge_over_worker_hold_needs_no_replaces_time(self):
        self._merge_over_automatic_hold("worker")

    def test_person_merge_over_deterministic_hold_needs_no_replaces_time(self):
        self._merge_over_automatic_hold("deterministic")

    def test_owner_merge_click_replaces_a_standing_hold(self):
        for verdict in ("hold", "needs-work"):
            with self.subTest(verdict=verdict):
                self._seed(verdict, "chat")
                row = bv.record_owner_merge_verdict(self.qdir, BRANCH, SHA1)
                self.assertEqual(row["verdict"], "merge")
                self.assertEqual(self._stored()["source"], "manual")

    def test_merge_over_a_persons_hold_is_refused(self):
        rec = self._seed("hold", "chat")
        resp = self._post({"verdict": "merge", "reasons": ["looks fine"], "source": "chat", "sha": SHA1})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(resp.get_json()["current"]["verifiedAt"], rec["verifiedAt"])
        self.assertEqual(self._stored()["verdict"], "hold")

    def test_a_standing_verdict_without_reasons_can_be_replaced(self):
        bv.record_verdict(self.qdir, BRANCH, SHA1, "hold", [], "chat")
        self.assertEqual(self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA1}).status_code, 200)

    def test_a_worker_cannot_replace_by_naming_the_time(self):
        rec = self._seed("needs-work", "chat")
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "worker", "sha": SHA1,
                           "replaces_time": rec["verifiedAt"], "supersede_reason": "tests pass"})
        self.assertEqual(resp.status_code, 409)

    def test_a_blank_reason_is_refused_and_a_wrong_type_is_a_400(self):
        rec = self._seed("needs-work", "chat")
        base = {"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA1, "replaces_time": rec["verifiedAt"]}
        self.assertEqual(self._post({**base, "supersede_reason": "  "}).status_code, 409)
        self.assertEqual(self._post({**base, "supersede_reason": ["x"]}).status_code, 400)
        self.assertEqual(self._stored()["verdict"], "needs-work")

    def test_batch_route_reports_the_refusal_and_accepts_the_named_form(self):
        rec = self._seed("hold", "chat")
        item = {"branch": BRANCH, "verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA1}
        post = lambda it: self.client.post("/api/git/branches/verdicts", json={"verdicts": [it]})
        resp = post(item)
        self.assertEqual(resp.status_code, 200)
        out = resp.get_json()["results"][0]
        self.assertFalse(out["succeeded"])
        self.assertEqual(out["current"]["verifiedAt"], rec["verifiedAt"])
        self.assertEqual(self._stored()["verdict"], "hold")
        out = post({**item, "replaces_time": rec["verifiedAt"], "supersede_reason": "second reader agrees"}).get_json()["results"][0]
        self.assertTrue(out["succeeded"])
        self.assertEqual(self._stored()["verdict"], "merge")

    def test_the_replaced_verdict_comes_first_in_the_history(self):
        rec = self._seed("needs-work", "chat")
        self._post({"verdict": "merge", "reasons": ["long " * 200], "source": "chat", "sha": SHA1,
                    "replaces_time": rec["verifiedAt"], "supersede_reason": "defect fixed"})
        first = self.write_log.call_args[0][5][0]
        self.assertIn(rec["verifiedAt"], first[:200])
        self.assertIn("defect fixed", first[:200])

    def _park(self, body):
        """The branch is on origin but not listed yet, so its verdict is parked."""
        listing, self.listing = self.listing, []
        with mock.patch("app._run_git", return_value=SHA1 + "\n"):
            resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", **body})
        self.listing = listing
        return resp

    def _apply(self):
        bvp.apply_pending_verdicts(self.qdir, self.repo, lambda force=False: self.listing, None, bv)

    def test_a_parked_merge_over_a_hold_is_refused_at_once(self):
        self._seed("hold", "chat")
        self.assertEqual(self._park({}).status_code, 409)
        self.assertIsNone(bvp.get_pending_verdict(self.qdir, BRANCH))

    def test_a_parked_merge_keeps_the_named_verdict_and_is_applied(self):
        rec = self._seed("hold", "chat")
        self.assertTrue(self._park({"replaces_time": rec["verifiedAt"], "supersede_reason": "reader agrees"}).get_json()["pending"])
        self._apply()
        self.assertEqual(self._stored()["verdict"], "merge")
        self.assertIsNone(bvp.get_pending_verdict(self.qdir, BRANCH))

    def test_a_needs_work_after_the_parked_merge_stands_and_the_parked_one_goes(self):
        self.assertTrue(self._park({}).get_json()["pending"])
        self._seed("needs-work", "chat")
        self._apply()
        self.assertEqual(self._stored()["verdict"], "needs-work")
        self.assertIsNone(bvp.get_pending_verdict(self.qdir, BRANCH))

    def test_merge_on_new_commit_is_accepted(self):
        self._seed("needs-work", "chat")
        self.listing = [{"branch": BRANCH, "headSha": SHA2, "mainBranch": "master"}]
        resp = self._post({"verdict": "merge", "reasons": ["reviewed"], "source": "chat", "sha": SHA2})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["written"])
        self.assertEqual(self._stored(SHA2)["verdict"], "merge")


    def test_listed_branch_with_invalidated_cache_is_recorded_without_a_rebuild(self):
        with mock.patch("app._list_unmerged_branches_uncached") as uncached, mock.patch("app._run_git", return_value=SHA1 + "\n"):
            resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA1})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["written"])
        self.assertFalse(uncached.called)

    def test_a_moved_head_is_parked_with_the_new_head_and_a_sha_that_is_neither_is_409(self):
        # Only an unlisted branch parks; the branch is not listed here and origin has moved to SHA2. The parking post names no sha.
        listing, self.listing = self.listing, []
        with mock.patch("app._run_git", return_value=SHA2 + "\n"):
            wrong = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": "c" * 40})
            new = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat"})
        self.listing = listing
        self.assertEqual(wrong.status_code, 409)
        self.assertEqual(wrong.get_json()["headSha"], SHA2)
        self.assertEqual(new.status_code, 200)
        self.assertTrue(new.get_json()["pending"])
        self.assertEqual(new.get_json()["headSha"], SHA2)
        self.assertIsNotNone(bvp.get_pending_verdict(self.qdir, BRANCH))

    def test_a_branch_listed_at_the_old_head_whose_origin_head_moved_saves_the_new_head(self):
        with mock.patch("app._run_git", return_value=SHA2 + "\n"):
            wrong = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": "c" * 40})
            new = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA2})
        self.assertEqual(wrong.status_code, 409)
        self.assertEqual(wrong.get_json()["headSha"], SHA2)
        self.assertEqual(new.status_code, 200)
        self.assertTrue(new.get_json()["recorded"])
        self.assertEqual(self._stored(SHA2)["verdict"], "merge")

    def test_the_listed_head_is_recorded_without_a_rev_parse(self):
        with mock.patch("app._run_git", return_value="") as git:
            resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA1})
        self.assertTrue(resp.get_json()["written"])
        self.assertFalse([c for c in git.call_args_list if c.args and c.args[0][:1] == ["rev-parse"]])

    def test_a_branch_on_origin_but_not_listed_is_parked_without_a_rebuild(self):
        with mock.patch("app._list_unmerged_branches_uncached") as uncached:
            resp = self._park({})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["pending"])
        self.assertFalse(uncached.called)
        self.assertIsNotNone(bvp.get_pending_verdict(self.qdir, BRANCH))

    def test_a_worker_merge_over_a_parked_hold_is_refused_and_the_hold_stays(self):
        self.assertEqual(self._park({"verdict": "hold", "source": "chat", "reasons": ["defect"]}).status_code, 200)
        resp = self._park({"verdict": "merge", "source": "worker", "reasons": ["tests pass"]})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(bvp.get_pending_verdict(self.qdir, BRANCH)["verdict"], "hold")

    def test_a_worker_merge_over_a_parked_needs_work_is_refused_and_it_stays(self):
        self.assertEqual(self._park({"verdict": "needs-work", "source": "chat", "reasons": ["defect"]}).status_code, 200)
        resp = self._park({"verdict": "merge", "source": "worker", "reasons": ["tests pass"]})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(bvp.get_pending_verdict(self.qdir, BRANCH)["verdict"], "needs-work")

    def test_an_unreadable_parked_file_refuses_the_new_verdict_and_is_not_overwritten(self):
        self.assertEqual(self._park({"verdict": "hold", "source": "chat", "reasons": ["defect"]}).status_code, 200)
        path = bvp._pending_path(self.qdir, BRANCH)
        path.write_text("{not json", encoding="utf-8")
        resp = self._park({"verdict": "merge", "source": "worker", "reasons": ["tests pass"]})
        self.assertEqual(resp.status_code, 500)
        self.assertIn("cannot be read", resp.get_json()["reason"])
        self.assertEqual(path.read_text(encoding="utf-8"), "{not json")

    def test_a_new_head_parks_normally_over_a_parked_hold_on_the_old_head(self):
        self.assertEqual(self._park({"verdict": "hold", "source": "chat", "reasons": ["defect"]}).status_code, 200)
        listing, self.listing = self.listing, []
        with mock.patch("app._run_git", return_value=SHA2 + "\n"):
            resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "worker"})
        self.listing = listing
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["pending"])
        self.assertEqual(bvp.get_pending_verdict(self.qdir, BRANCH)["headSha"], SHA2)

    def test_a_listed_branch_whose_origin_head_moved_saves_the_new_head_and_a_sha_that_is_neither_is_409(self):
        # Listed at SHA1; origin has moved to SHA2.
        with mock.patch("app._run_git", return_value=SHA2 + "\n"):
            neither = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": "c" * 40})
            new = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA2})
        self.assertEqual(neither.status_code, 409)
        self.assertEqual(neither.get_json()["headSha"], SHA2)
        self.assertEqual(new.status_code, 200)
        self.assertTrue(new.get_json()["recorded"])
        self.assertEqual(self._stored(SHA2)["verdict"], "merge")

    def test_a_branch_on_neither_the_list_nor_origin_answers_404(self):
        self.listing = []
        with mock.patch("app._run_git", side_effect=RuntimeError("no such ref")):
            resp = self.client.post("/api/git/branches/agent/nowhere/verdict",
                                    json={"verdict": "merge", "reasons": ["ok"], "source": "chat"})
        self.assertEqual(resp.status_code, 404)
        self.assertIsNone(bvp.get_pending_verdict(self.qdir, "agent/nowhere"))

    # Focused supersede-rule tests (added for the Python mutant gap).
    # Hand-applied mutants of python/dashboard/branch_verdicts.py, each restored from a saved copy and checked with cmp:
    # MUTANT guard: SUPERSEDE_GUARDED = () -> 12 of 34 tests FAIL (e.g. test_merge_over_needs_work_is_refused_and_stored_verdict_kept, test_a_parked_merge_over_a_hold_is_refused_at_once); restored, cmp ok.
    # MUTANT allowed: _supersede_allowed returns True -> 10 of 34 tests FAIL (e.g. test_wrong_replaces_time_is_refused, test_a_verified_at_one_character_off_does_not_replace_a_hold); restored, cmp ok.
    # MUTANT refuse: _refuse_supersede never raises -> 10 of 34 tests FAIL (e.g. test_merge_over_a_persons_hold_is_refused, test_a_parked_merge_over_a_hold_is_refused_unless_it_names_the_parked_time); restored, cmp ok.
    def test_a_hold_with_reasons_is_replaced_by_a_merge_naming_its_exact_time_and_a_reason(self):
        rec = self._seed("hold", "chat")
        resp = self._post({"verdict": "merge", "reasons": ["fixed"], "source": "chat", "sha": SHA1,
                           "replaces_time": rec["verifiedAt"], "supersede_reason": "reader agrees"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self._stored()["verdict"], "merge")

    def test_a_verified_at_one_character_off_does_not_replace_a_hold(self):
        rec = self._seed("hold", "chat")
        off = rec["verifiedAt"][:-1] + "X"
        self.assertNotEqual(off, rec["verifiedAt"])
        resp = self._post({"verdict": "merge", "reasons": ["fixed"], "source": "chat", "sha": SHA1,
                           "replaces_time": off, "supersede_reason": "reader agrees"})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(self._stored()["verdict"], "hold")

    def test_a_whitespace_only_reason_does_not_replace_a_hold(self):
        rec = self._seed("hold", "chat")
        resp = self._post({"verdict": "merge", "reasons": ["fixed"], "source": "chat", "sha": SHA1,
                           "replaces_time": rec["verifiedAt"], "supersede_reason": "   "})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(self._stored()["verdict"], "hold")

    def test_a_needs_work_without_reasons_can_be_replaced_by_a_merge(self):
        bv.record_verdict(self.qdir, BRANCH, SHA1, "needs-work", [], "chat")
        self.assertEqual(self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA1}).status_code, 200)
        self.assertEqual(self._stored()["verdict"], "merge")

    def test_a_deterministic_needs_work_with_reasons_is_not_guarded(self):
        bv.record_verdict(self.qdir, BRANCH, SHA1, "needs-work", ["lint fails"], "deterministic")
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": SHA1})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self._stored()["verdict"], "merge")

    def test_a_parked_merge_over_a_hold_is_refused_unless_it_names_the_parked_time(self):
        self.assertEqual(self._park({"verdict": "hold", "source": "chat", "reasons": ["defect"]}).status_code, 200)
        parked_at = bvp.get_pending_verdict(self.qdir, BRANCH)["parkedAt"]
        wrong = self._park({"replaces_time": "1999-01-01T00:00:00Z", "supersede_reason": "reader agrees"})
        self.assertEqual(wrong.status_code, 409)
        self.assertEqual(bvp.get_pending_verdict(self.qdir, BRANCH)["verdict"], "hold")
        right = self._park({"replaces_time": parked_at, "supersede_reason": "reader agrees"})
        self.assertEqual(right.status_code, 200)
        self.assertTrue(right.get_json()["pending"])
        self.assertEqual(bvp.get_pending_verdict(self.qdir, BRANCH)["verdict"], "merge")


if __name__ == "__main__":
    unittest.main()
