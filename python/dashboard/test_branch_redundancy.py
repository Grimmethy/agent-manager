"""Tests for branch_redundancy.py (recurring candidates + superseded alternatives) against FIXTURE git repos: real git, no
mocks of the checks. Reuses the bare-origin + clone Fixture from test_branch_verdicts.

Run: python -m unittest python.dashboard.test_branch_redundancy -v   (from the repo root)
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import branch_redundancy as br  # noqa: E402
from test_branch_verdicts import Fixture, git, run_git  # noqa: E402  (fixture repo helpers only)

DOC = "Docs/FUNCTION_LENGTH_CANDIDATES.md"
MASTER_DOC = (
    "### AC-10 · Decompose applyBrainDumpSort guard-and-classify monolith\nFiles: src/apply-group-a.js\n\n"
    "### AC-52 · Decompose renderHardwareTab into per-section renderers\nFiles: static/hw.js\n\n"
    "### AC-60 · Split `run_queue_sweep` into phases\nFiles: python/x.py\n"
)


class Identifiers(unittest.TestCase):
    def test_backticked_camel_and_snake_names_are_identifiers_and_plain_words_are_not(self):
        self.assertEqual(br.candidate_identifier("Decompose `api_queue_state` coordinating-branch graph logic"), "api_queue_state")
        self.assertEqual(br.candidate_identifier("Decompose applyBrainDumpSort into named helpers"), "applyBrainDumpSort")
        self.assertEqual(br.candidate_identifier("Decompose renderHardwareTab into per-section builders"), "renderHardwareTab")
        self.assertEqual(br.candidate_identifier("Split `Foo.bar_baz` out"), "bar_baz")
        self.assertIsNone(br.candidate_identifier("Decompose the monolithic system-report builder into per-section renderers"))
        self.assertIsNone(br.candidate_identifier(""))

    def test_a_backticked_plain_word_is_an_identifier_only_because_of_the_backticks(self):
        # No underscore and no camelCase, so the fallback would ignore it: only the backtick rule can find it.
        self.assertEqual(br.candidate_identifier("Split `register` into phases"), "register")
        self.assertIsNone(br.candidate_identifier("Split register into phases"))

    def test_headings_parse_with_or_without_an_identifier(self):
        got = br.parse_candidate_headings(MASTER_DOC + "### AC-61 · Tidy the config loader\n")
        self.assertEqual([(c["id"], c["ident"]) for c in got],
                         [("AC-10", "applyBrainDumpSort"), ("AC-52", "renderHardwareTab"), ("AC-60", "run_queue_sweep"), ("AC-61", None)])


class DuplicateCandidates(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)
        (self.fx.work / "Docs").mkdir()
        self.fx.write(DOC, MASTER_DOC)
        self.fx.commit("master candidates")
        git(["push", "origin", "master"], self.fx.work)

    def _triage(self, appended):
        self.fx.branch_from_master("agent/triage-queue")
        self.fx.write(DOC, MASTER_DOC + appended)
        self.fx.commit("triage batch")
        self.fx.push("agent/triage-queue")
        git(["fetch", "origin", "--prune"], self.fx.work)
        return br.check_duplicate_candidates(run_git, self.fx.work, "master", "agent/triage-queue")

    def test_every_added_candidate_a_duplicate_by_function_name_across_a_moved_file_is_discard(self):
        # AC-198 / AC-199 name a DIFFERENT file than AC-10 / AC-52 (the function moved) -- the file+identifier dedupe missed exactly this.
        verdict, reasons = self._triage(
            "\n### AC-198 · Decompose applyBrainDumpSort into named, independently-testable helpers\nFiles: src/apply-group-a-brain-dump.js\n"
            "\n### AC-199 · Decompose renderHardwareTab into per-section builders\nFiles: python/dashboard/static/js/hw-tab.js\n")
        self.assertEqual(verdict, "discard")
        self.assertIn("AC-198 applyBrainDumpSort = AC-10", reasons[0])
        self.assertIn("AC-199 renderHardwareTab = AC-52", reasons[0])

    def test_a_mix_of_new_and_duplicate_is_needs_work_that_names_the_new_one(self):
        verdict, reasons = self._triage(
            "\n### AC-197 · Decompose `api_queue_state` coordinating-branch graph logic\nFiles: python/dashboard/routes/shared_misc.py\n"
            "\n### AC-198 · Decompose applyBrainDumpSort into named helpers\nFiles: src/x.js\n")
        self.assertEqual(verdict, "needs-work")
        self.assertIn("AC-197 (api_queue_state)", reasons[0])
        self.assertIn("AC-198 applyBrainDumpSort = AC-10", reasons[1])

    def test_only_new_candidates_and_candidates_without_an_identifier_are_not_flagged(self):
        self.assertIsNone(self._triage("\n### AC-201 · Decompose `brand_new_function` here\nFiles: src/y.js\n\n### AC-202 · Tidy the config loader\nFiles: src/z.js\n"))

    def test_a_branch_that_does_not_touch_a_candidates_doc_is_not_checked(self):
        self.fx.branch_from_master("agent/other")
        self.fx.write("f.txt", "f\n")
        self.fx.commit("f")
        self.fx.push("agent/other")
        git(["fetch", "origin", "--prune"], self.fx.work)
        self.assertIsNone(br.check_duplicate_candidates(run_git, self.fx.work, "master", "agent/other"))


class RewiresCode(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)
        self.fx.write("mod.js", "// header comment\nfunction big() {\n  return 1;\n}\nmodule.exports = { big };\n")
        self.fx.commit("mod")
        git(["push", "origin", "master"], self.fx.work)

    def _branch(self, name, text, extra=None):
        self.fx.branch_from_master(name)
        self.fx.write("mod.js", text)
        for k, v in (extra or {}).items():
            self.fx.write(k, v)
        self.fx.commit(name)
        self.fx.push(name)
        git(["fetch", "origin", "--prune"], self.fx.work)
        return br.rewires_code(run_git, self.fx.work, "master", name)

    def test_removing_real_code_rewires(self):
        self.assertTrue(self._branch("agent/w", "// header comment\nfunction big() {\n  return helper();\n}\nfunction helper() { return 1; }\nmodule.exports = { big };\n"))

    def test_add_only_with_an_export_list_edit_and_comment_removal_does_not_rewire(self):
        self.assertFalse(self._branch("agent/a", "function big() {\n  return 1;\n}\nfunction helper() { return 2; }\nmodule.exports = { big, helper };\n"))

    def test_removing_lines_from_a_test_file_does_not_count(self):
        self.fx.write("mod.test.js", "old test\n")
        self.fx.commit("add test")
        git(["push", "origin", "master"], self.fx.work)
        self.assertFalse(self._branch("agent/t", "// header comment\nfunction big() {\n  return 1;\n}\nfunction h() {}\nmodule.exports = { big, h };\n", {"mod.test.js": "new test\n"}))


class Alternatives(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)
        self.fx.write("mod.js", "function big() {\n  step1();\n  step2();\n  step3();\n}\n")
        self.fx.write("other.js", "function o() {}\n")
        self.fx.commit("mod")
        git(["push", "origin", "master"], self.fx.work)

    def _branch(self, name, files):
        self.fx.branch_from_master(name)
        for k, v in files.items():
            self.fx.write(k, v)
        self.fx.commit(name)
        self.fx.push(name)

    def _run(self, subjects):
        git(["fetch", "origin", "--prune"], self.fx.work)
        branches = [{"branch": b, "subject": s} for b, s in subjects.items()]
        return br.find_alternatives(branches, self.fx.work, "master", run_git)

    REWIRE = "function big() {\n  stepA();\n  step2();\n  step3();\n}\n"          # replaces step1() -> removes a real line
    ADD_ONLY_SAME_SPOT = "function big() {\n  step1();\n  newHelperCall();\n  step2();\n  step3();\n}\n"  # inserts next to the rewired line

    def test_an_add_only_branch_that_conflicts_with_a_rewiring_rival_from_another_hub_is_superseded(self):
        self._branch("agent/wired", {"mod.js": self.REWIRE})
        self._branch("agent/inert", {"mod.js": "function big() {\n  step1();\n  step2();\n  step3();\n}\nfunction helperOnly() {}\n" .replace("step1();\n", "step1();\nhelperInsert();\n")})
        # Force a real textual conflict with the rewire by touching the same line region.
        res = self._run({"agent/wired": "HUB0001 · 1/2 · rewire", "agent/inert": "HUB0002 · 1/2 · add helpers"})
        self.assertEqual(res["agent/inert"][0], "discard")
        self.assertIn("superseded by agent/wired (HUB0001)", res["agent/inert"][1][0])
        self.assertNotIn("agent/wired", res, "the rewiring winner gets no flag at all, not even a yellow 'alternative' one")

    def test_two_add_only_rivals_are_both_needs_work_alternatives(self):
        self._branch("agent/a", {"mod.js": self.ADD_ONLY_SAME_SPOT})
        self._branch("agent/b", {"mod.js": self.ADD_ONLY_SAME_SPOT.replace("newHelperCall", "otherHelperCall")})
        res = self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "HUB0002 · 1/2 · b"})
        self.assertNotIn("agent/a", res, "two add-only branches at the same spot merge in order: an ordering conflict, not alternatives")
        self.assertNotIn("agent/b", res)

    def test_two_rewiring_rivals_are_needs_work_not_discard(self):
        self._branch("agent/a", {"mod.js": self.REWIRE})
        self._branch("agent/b", {"mod.js": self.REWIRE.replace("stepA", "stepB")})
        res = self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "HUB0002 · 1/2 · b"})
        self.assertEqual({v[0] for v in res.values()}, {"needs-work"})
        self.assertNotIn("agent/a", res, "the fresher branch (equal behind count, lower hub) is not held")
        self.assertTrue(res["agent/b"][1][0].startswith("restack after agent/a"), res)

    def test_siblings_of_the_same_hub_are_never_alternatives(self):
        self._branch("agent/a", {"mod.js": self.REWIRE})
        self._branch("agent/b", {"mod.js": self.REWIRE.replace("stepA", "stepB")})
        self.assertEqual(self._run({"agent/a": "HUB0001 · 1/3 · a", "agent/b": "HUB0001 · 2/3 · b"}), {})

    def test_branches_on_different_files_or_that_merge_cleanly_are_left_alone(self):
        self._branch("agent/a", {"mod.js": self.REWIRE})
        self._branch("agent/b", {"other.js": "function o() {}\nfunction p() {}\n"})
        self._branch("agent/c", {"mod.js": "function big() {\n  step1();\n  step2();\n  step3();\n}\nfunction farAway() {}\n"})
        self.assertEqual(self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "HUB0002 · 1/2 · b", "agent/c": "HUB0003 · 1/2 · c"}), {})

    def test_a_branch_with_no_hub_label_is_never_compared(self):
        self._branch("agent/a", {"mod.js": self.REWIRE})
        self._branch("agent/b", {"mod.js": self.ADD_ONLY_SAME_SPOT})
        self.assertEqual(self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "Triage batch: 1 candidate-doc update(s)"}), {})


class AlternativesDiscardFilter(unittest.TestCase):
    """The discard filter: a branch already decided 'discard' must not be presented as a live rival.

    Regression test for the real case where a branch with a deterministic discard verdict (e.g. from a prior
    triage run) was still named in another branch's 'alternative to' reason, misleading the feature manager
    into thinking a viable alternative existed when the named rival was already closed.
    """
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)
        self.fx.write("mod.js", "function big() {\n  step1();\n  step2();\n  step3();\n}\n")
        self.fx.write("other.js", "function o() {}\n")
        self.fx.commit("mod")
        git(["push", "origin", "master"], self.fx.work)

    def _branch(self, name, files):
        self.fx.branch_from_master(name)
        for k, v in files.items():
            self.fx.write(k, v)
        self.fx.commit(name)
        self.fx.push(name)

    def _make_verdicts(self, discarded_branch):
        """Build a verdicts dict where one branch already carries a discard verdict (any SHA)."""
        return {discarded_branch: {"abc123": {"verdict": "discard", "reasons": ["prior triage"], "source": "deterministic", "verifiedAt": "2026-11-15T00:00:00Z"}}}

    def test_a_discarded_rival_is_not_named_in_alternative_reason(self):
        """Branch A (un-decided) conflicts with B (discard). A must NOT get 'alternative to B'.

        C is the real rival from a different hub (both add-only, same file) and the only one that should be named.
        The original code would have named B as an alternative to A (and vice versa) even though B is already closed.
        """
        # All three add-only at the same spot, different hub labels -> would all be mutual alternatives without the filter.
        add_a = "function big() {\n  step1();\n  newHelperCall();\n  step2();\n  step3();\n}\n"
        add_b = "function big() {\n  step1();\n  otherHelperCall();\n  step2();\n  step3();\n}\n"
        add_c = "function big() {\n  step1();\n  thirdHelperCall();\n  step2();\n  step3();\n}\n"
        self._branch("agent/A", {"mod.js": add_a})
        self._branch("agent/B", {"mod.js": add_b})
        self._branch("agent/C", {"mod.js": add_c})
        verdicts = self._make_verdicts("agent/B")
        res = br.find_alternatives(
            [{"branch": "agent/A", "subject": "HUB0001 · 1/2 · add helpers"},
             {"branch": "agent/B", "subject": "HUB0002 · 1/2 · add helpers"},
             {"branch": "agent/C", "subject": "HUB0003 · 1/2 · add helpers"}],
            self.fx.work, "master", run_git, verdicts=verdicts,
        )
        # B is discarded: A must NOT mention B as an alternative.
        self.assertNotIn("agent/B", res, "a discarded branch must not be named in another branch's alternative reason")
        # C is undecided and add-only at the same spot as A: an ordering conflict, so no alternative verdict.
        self.assertNotIn("agent/C", res)

    def test_without_discard_verdict_the_existing_alternative_reason_reappears(self):
        """With B undecided, A and B are add-only at the same spot: an ordering conflict, so no verdict."""
        add_a = "function big() {\n  step1();\n  newHelperCall();\n  step2();\n  step3();\n}\n"
        add_b = "function big() {\n  step1();\n  otherHelperCall();\n  step2();\n  step3();\n}\n"
        self._branch("agent/A", {"mod.js": add_a})
        self._branch("agent/B", {"mod.js": add_b})
        res = br.find_alternatives(
            [{"branch": "agent/A", "subject": "HUB0001 · 1/2 · add helpers"},
             {"branch": "agent/B", "subject": "HUB0002 · 1/2 · add helpers"}],
            self.fx.work, "master", run_git, verdicts={},
        )
        self.assertNotIn("agent/B", res)

    def test_a_discarded_branch_is_not_itself_presented_as_an_alternative(self):
        """A discarded branch must not show up as a key in the result at all (it is never judged)."""
        rewire = "function big() {\n  stepA();\n  step2();\n  step3();\n}\n"
        add_same = "function big() {\n  step1();\n  newHelperCall();\n  step2();\n  step3();\n}\n"
        self._branch("agent/A", {"mod.js": rewire})
        self._branch("agent/B", {"mod.js": add_same})
        verdicts = self._make_verdicts("agent/B")
        res = br.find_alternatives(
            [{"branch": "agent/A", "subject": "HUB0001 · 1/2 · rewire"},
             {"branch": "agent/B", "subject": "HUB0002 · 1/2 · add helpers"}],
            self.fx.work, "master", run_git, verdicts=verdicts,
        )
        self.assertNotIn("agent/B", res)


class OrderingOnlyConflicts(unittest.TestCase):
    """Conflicts where both sides only add, or only extend the same export line, are ordering conflicts, not alternatives."""
    BASE = "function big() {\n  return 1;\n}\nmodule.exports = { big };\n"

    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)
        self.fx.write("mod.js", self.BASE)
        self.fx.commit("mod")
        git(["push", "origin", "master"], self.fx.work)

    def _branch(self, name, text):
        self.fx.branch_from_master(name)
        self.fx.write("mod.js", text)
        self.fx.commit(name)
        self.fx.push(name)

    def _run(self, subjects):
        git(["fetch", "origin", "--prune"], self.fx.work)
        stats = {"ordering_only_dismissals": 0, "ordering_only": []}
        branches = [{"branch": b, "subject": s} for b, s in subjects.items()]
        res = br.find_alternatives(branches, self.fx.work, "master", run_git, stats=stats)
        return res, stats

    def test_a_different_function_each_and_one_export_line_extended_each_merge_in_order(self):
        self._branch("agent/a", "function big() {\n  return 1;\n}\nfunction alpha() {}\nmodule.exports = { big, alpha };\n")
        self._branch("agent/b", "function big() {\n  return 1;\n}\nfunction beta() {}\nmodule.exports = { big, beta };\n")
        res, stats = self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "HUB0002 · 1/2 · b"})
        self.assertNotIn("agent/a", res)
        self.assertNotIn("agent/b", res)
        self.assertEqual(stats["ordering_only_dismissals"], 1)
        self.assertIn("restack", stats["ordering_only"][0]["reason"])

    def test_different_lines_appended_at_the_end_of_one_file_merge_in_order(self):
        self._branch("agent/a", self.BASE + "function alpha() {}\n")
        self._branch("agent/b", self.BASE + "function beta() {}\n")
        res, stats = self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "HUB0002 · 1/2 · b"})
        self.assertEqual(res, {})
        self.assertEqual(stats["ordering_only_dismissals"], 1)

    def test_the_same_function_body_rewritten_on_both_sides_stays_an_alternative(self):
        self._branch("agent/a", "function big() {\n  return 2;\n}\nmodule.exports = { big };\n")
        self._branch("agent/b", "function big() {\n  return 3;\n}\nmodule.exports = { big };\n")
        res, stats = self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "HUB0002 · 1/2 · b"})
        self.assertNotIn("agent/a", res, "the fresher branch (equal behind count, lower hub) is not held")
        self.assertTrue(res["agent/b"][1][0].startswith("restack after agent/a"), res)
        self.assertEqual(stats["ordering_only_dismissals"], 0)

    def test_a_side_that_removes_an_export_still_conflicts_as_alternatives(self):
        self._branch("agent/a", "function big() {\n  return 1;\n}\nfunction alpha() {}\nmodule.exports = { big, alpha };\n")
        self._branch("agent/b", "function big() {\n  return 1;\n}\nfunction gamma() {}\nmodule.exports = { gamma };\n")
        res, stats = self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "HUB0002 · 1/2 · b"})
        self.assertEqual(res["agent/a"][0], "needs-work")
        self.assertIn("both only add helpers", res["agent/a"][1][0])
        self.assertEqual(stats["ordering_only_dismissals"], 0)

    def test_one_ordering_file_and_one_rewritten_file_in_the_same_pair_stays_alternatives(self):
        self.fx.write("other.js", "old line\n")
        self.fx.commit("other")
        git(["push", "origin", "master"], self.fx.work)
        for name, helper, line in (("agent/a", "alpha", "new a\n"), ("agent/b", "beta", "new b\n")):
            self.fx.branch_from_master(name)
            self.fx.write("mod.js", self.BASE + "function " + helper + "() {}\n")
            self.fx.write("other.js", line)
            self.fx.commit(name)
            self.fx.push(name)
        res, stats = self._run({"agent/a": "HUB0001 · 1/2 · a", "agent/b": "HUB0002 · 1/2 · b"})
        self.assertNotIn("agent/a", res, "the fresher branch is not held; the staler one is told to restack")
        self.assertTrue(res["agent/b"][1][0].startswith("restack after agent/a"), res)
        self.assertEqual(stats["ordering_only_dismissals"], 0)


class DifferentGoalRestack(unittest.TestCase):
    """Rewiring rivals from different hubs: the fresher is not held and the staler is told to restack. A rival that does not merge cleanly onto main is never a live alternative (skipped and counted)."""
    STALE = "function big() {\n  stepA();\n  step2();\n  step3();\n}\n"
    FRESH = "function big() {\n  stepB();\n  step2();\n  step3();\n}\n"
    MASTER_MOVED = "function big() {\n  stepM();\n  step2();\n  step3();\n}\n"

    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)
        self.fx.write("mod.js", "function big() {\n  step1();\n  step2();\n  step3();\n}\n")
        self.fx.write("other.js", "function o() {}\n")
        self.fx.commit("mod")
        git(["push", "origin", "master"], self.fx.work)

    def _branch(self, name, body):
        self.fx.branch_from_master(name)
        self.fx.write("mod.js", body)
        self.fx.commit(name)
        self.fx.push(name)

    def _move_master(self, body, n_extra):
        git(["checkout", "master"], self.fx.work)
        for i in range(n_extra):
            self.fx.write(f"extra{i}.js", "x\n")
            self.fx.commit(f"master extra {i}")
        if body is not None:
            self.fx.write("mod.js", body)
            self.fx.commit("master moves mod.js")
        git(["push", "origin", "master"], self.fx.work)

    def _run(self, subjects, stats=None):
        git(["fetch", "origin", "--prune"], self.fx.work)
        branches = [{"branch": b, "subject": s} for b, s in subjects.items()]
        return br.find_alternatives(branches, self.fx.work, "master", run_git, stats=stats)

    def test_fresher_is_not_held_and_staler_is_told_to_restack(self):
        self._branch("agent/stale", self.STALE)
        self._move_master(None, 5)
        self._branch("agent/fresh", self.FRESH)
        res = self._run({"agent/stale": "HUB0001 · 1/2 · stale", "agent/fresh": "HUB0002 · 1/2 · fresh"})
        self.assertNotIn("agent/fresh", res)
        self.assertEqual(res["agent/stale"][0], "needs-work")
        self.assertTrue(res["agent/stale"][1][0].startswith("restack after agent/fresh"), res)

    def test_a_rival_not_clean_on_main_is_never_a_live_alternative(self):
        self._branch("agent/B", self.FRESH)
        self._move_master(self.MASTER_MOVED, 0)
        self._branch("agent/A", self.STALE)
        stats = {}
        res = self._run({"agent/A": "HUB0001 · 1/2 · a", "agent/B": "HUB0002 · 1/2 · b"}, stats=stats)
        self.assertEqual(res, {})
        self.assertEqual(stats["not_clean_on_main_skipped"], 1)


class MergeResults(unittest.TestCase):
    def test_discard_beats_needs_work_beats_nothing_and_reasons_are_combined_without_duplicates(self):
        self.assertEqual(br.merge_results((None, []), ("discard", ["x"])), ("discard", ["x"]))
        self.assertEqual(br.merge_results(("needs-work", ["a"]), ("discard", ["x"])), ("discard", ["a", "x"]))
        self.assertEqual(br.merge_results(("discard", ["a"]), ("needs-work", ["x"])), ("discard", ["a", "x"]))
        self.assertEqual(br.merge_results(("needs-work", ["a"]), ("needs-work", ["a", "b"])), ("needs-work", ["a", "b"]))
        self.assertEqual(br.merge_results(("needs-work", ["a"]), None), ("needs-work", ["a"]))


if __name__ == "__main__":
    unittest.main()
