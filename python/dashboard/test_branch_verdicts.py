"""Tests for branch_verdicts.py (Unmerged Branches verdicts) against a FIXTURE git repo -- real git, no mocks
of the checks. A bare 'origin' plus a clone gives real origin/<branch> refs, which is what the checks read.

Run: python -m unittest python.dashboard.test_branch_verdicts -v   (from the repo root)
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import branch_redundancy as br  # noqa: E402
import branch_verdicts as bv  # noqa: E402


def git(args, cwd):
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=str(cwd), check=True,
                          capture_output=True, text=True).stdout


def run_git(args, cwd):
    """Same contract as app.py's _run_git: raises RuntimeError with the output on a nonzero exit."""
    proc = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {(proc.stderr or proc.stdout).strip()}")
    return proc.stdout


class Fixture:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.origin, self.work, self.queue = root / "origin.git", root / "work", root / "queue"
        self.queue.mkdir()
        git(["init", "--bare", "-b", "master", str(self.origin)], root)
        git(["clone", str(self.origin), str(self.work)], root)
        git(["checkout", "-b", "master"], self.work)
        self.write("shared.txt", "line1\nline2\nline3\n")
        self.write("cands.md", "### AC-1\n")
        self.commit("base")
        git(["push", "origin", "master"], self.work)

    def write(self, name, text):
        (self.work / name).write_text(text)

    def commit(self, msg):
        git(["add", "-A"], self.work)
        git(["commit", "-m", msg], self.work)

    def branch_from_master(self, name):
        git(["checkout", "-B", name, "master"], self.work)

    def push(self, name):
        git(["push", "-f", "origin", name], self.work)
        git(["checkout", "master"], self.work)

    def sha(self, name):
        return git(["rev-parse", f"origin/{name}"], self.work).strip()

    def cleanup(self):
        self.tmp.cleanup()


class UnusedDuplicateNameCheck(unittest.TestCase):
    """Rule 2: one new module nothing calls, whose exact file name another open branch also adds, is needs-work."""

    def setUp(self):
        self.f = Fixture()
        self.addCleanup(self.f.cleanup)

    def add_branch(self, name, files):
        self.f.branch_from_master(name)
        for rel in files:
            p = self.f.work / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("export const x = 1;\n")
        self.f.commit("add " + name)
        self.f.push(name)
        git(["fetch", "origin", "--prune"], self.f.work)

    def verdict(self, branch):
        # Through run_deterministic_checks, so the call site is covered too: (verdict, reasons).
        return bv.run_deterministic_checks(self.f.work, "master", branch, run_git)

    def test_same_file_name_on_another_open_branch_is_needs_work(self):
        self.add_branch("agent/a", ["src/checks/x.js"])
        self.add_branch("agent/b", ["lib/x.js"])
        self.assertEqual(self.verdict("agent/a"),
                         ("needs-work", ["unused, and another open branch adds x.js"]))

    def test_same_stem_different_file_name_unchanged(self):
        self.add_branch("agent/c", ["src/checks/x.js"])
        self.add_branch("agent/d", ["lib/x.py"])
        self.assertEqual(self.verdict("agent/c"), (None, []))

    def test_single_unused_module_with_no_twin_unchanged(self):
        self.add_branch("agent/e", ["src/checks/x.js"])
        self.assertEqual(self.verdict("agent/e"), (None, []))


class RepoNamedFolderCheck(unittest.TestCase):
    """Rule 1: a branch adding files under a top-level folder named after the repo, which master lacks, is needs-work.
    The clone is named 'agent-manager' so the repo name is the basename of the working directory."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.origin, self.work = root / "origin.git", root / "agent-manager"
        git(["init", "--bare", "-b", "master", str(self.origin)], root)
        git(["clone", str(self.origin), str(self.work)], root)
        git(["checkout", "-b", "master"], self.work)
        (self.work / "shared.txt").write_text("line1\n")
        git(["add", "-A"], self.work)
        git(["commit", "-m", "base"], self.work)
        git(["push", "origin", "master"], self.work)

    def add_branch(self, name, files):
        git(["checkout", "-B", name, "master"], self.work)
        for rel in files:
            p = self.work / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("x\n")
        git(["add", "-A"], self.work)
        git(["commit", "-m", "add " + name], self.work)
        git(["push", "-f", "origin", name], self.work)
        git(["checkout", "master"], self.work)
        git(["fetch", "origin", "--prune"], self.work)

    def verdict(self, branch):
        return bv._check_repo_named_new_folder(run_git, self.work, "master", branch)

    def test_html_script_paths_need_work(self):
        self.add_branch("agent/HUB1048-01", [
            "agent-manager/src/checks/html-script-parse.js",
            "agent-manager/src/checks/html-script-parse.test.js",
        ])
        hit = self.verdict("agent/HUB1048-01")
        self.assertEqual(hit, ("needs-work", [
            "new files under a folder named after the repo: agent-manager/src/checks/html-script-parse.js; did the draft prefix the repo name?"]))

    def test_verdict_path_reports_misplaced_prefix(self):
        # Goes through run_deterministic_checks (the verdict path), so disabling the call there fails this test.
        self.add_branch("agent/HUB1048-01-verdict", [
            "agent-manager/src/checks/html-script-parse.js",
            "agent-manager/src/checks/html-script-parse.test.js",
        ])
        verdict, reasons = bv.run_deterministic_checks(self.work, "master", "agent/HUB1048-01-verdict", run_git)
        self.assertEqual(verdict, "needs-work")
        self.assertIn("new files under a folder named after the repo: agent-manager/src/checks/html-script-parse.js; did the draft prefix the repo name?", reasons)

    def test_normal_src_path_unchanged(self):
        self.add_branch("agent/normal", ["src/checks/x.js"])
        self.assertIsNone(self.verdict("agent/normal"))

    def test_real_top_level_repo_named_folder_unchanged(self):
        # master already has agent-manager/ at top level, so a branch adding under it is not a misplaced prefix.
        git(["checkout", "-B", "master", "master"], self.work)
        (self.work / "agent-manager").mkdir()
        (self.work / "agent-manager" / "keep.txt").write_text("k\n")
        git(["add", "-A"], self.work)
        git(["commit", "-m", "real folder"], self.work)
        git(["push", "origin", "master"], self.work)
        self.add_branch("agent/real", ["agent-manager/src/a.js"])
        self.assertIsNone(self.verdict("agent/real"))


class DeterministicChecks(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)

    def check(self, branch):
        git(["fetch", "origin", "--prune"], self.fx.work)
        return bv.run_deterministic_checks(self.fx.work, "master", branch, run_git)

    def test_already_on_master_via_different_sha_is_discard(self):
        self.fx.branch_from_master("agent/dup")
        self.fx.write("feature.txt", "new feature\n")
        self.fx.commit("add feature")
        self.fx.push("agent/dup")
        # Land the same patch on master under a different SHA (cherry-pick keeps the patch-id).
        git(["cherry-pick", "origin/agent/dup"], self.fx.work)
        git(["commit", "--amend", "-m", "landed by hand"], self.fx.work)
        git(["push", "origin", "master"], self.fx.work)
        verdict, reasons = self.check("agent/dup")
        self.assertEqual(verdict, "discard")
        self.assertIn("already on master (patch-id match)", reasons)
        self.assertEqual(len(reasons), 1, "the reverse-apply sanity check should confirm, not warn")

    def test_redundant_rescued_snapshot_is_discard(self):
        self.fx.branch_from_master("agent/triage-queue")
        self.fx.write("cands.md", "### AC-1\n### AC-2\n### AC-3\n")
        self.fx.commit("triage batch")
        self.fx.push("agent/triage-queue")
        self.fx.branch_from_master("agent/triage-queue-rescued-20260925")
        self.fx.write("cands.md", "### AC-1\n### AC-2\n")
        self.fx.commit("rescued snapshot")
        self.fx.push("agent/triage-queue-rescued-20260925")
        verdict, reasons = self.check("agent/triage-queue-rescued-20260925")
        self.assertEqual(verdict, "discard")
        self.assertEqual(reasons, ["snapshot of agent/triage-queue, zero unique lines"])

    def test_rescued_snapshot_with_a_unique_line_is_not_discarded(self):
        self.fx.branch_from_master("agent/triage-queue")
        self.fx.write("cands.md", "### AC-1\n### AC-2\n")
        self.fx.commit("triage batch")
        self.fx.push("agent/triage-queue")
        self.fx.branch_from_master("agent/triage-queue-rescued-x")
        self.fx.write("cands.md", "### AC-1\n### AC-99 only here\n")
        self.fx.commit("rescued snapshot with a unique candidate")
        self.fx.push("agent/triage-queue-rescued-x")
        verdict, _ = self.check("agent/triage-queue-rescued-x")
        self.assertNotEqual(verdict, "discard")

    def test_conflict_is_needs_work_and_names_the_files(self):
        self.fx.branch_from_master("agent/conflicting")
        self.fx.write("shared.txt", "line1\nBRANCH\nline3\n")
        self.fx.commit("branch edit")
        self.fx.push("agent/conflicting")
        self.fx.write("shared.txt", "line1\nMASTER\nline3\n")
        self.fx.commit("master edit")
        git(["push", "origin", "master"], self.fx.work)
        verdict, reasons = self.check("agent/conflicting")
        self.assertEqual(verdict, "needs-work")
        self.assertIn("shared.txt", reasons[0])

    def test_genuinely_unique_clean_branch_stays_grey_and_never_merge(self):
        self.fx.branch_from_master("agent/unique")
        self.fx.write("brand-new.txt", "only on this branch\n")
        self.fx.commit("unique work")
        self.fx.push("agent/unique")
        verdict, reasons = self.check("agent/unique")
        self.assertIsNone(verdict)
        self.assertEqual(reasons, [])

    def test_extra_warnings_turn_a_quiet_branch_yellow_but_never_green(self):
        self.fx.branch_from_master("agent/unique2")
        self.fx.write("n.txt", "x\n")
        self.fx.commit("work")
        self.fx.push("agent/unique2")
        git(["fetch", "origin", "--prune"], self.fx.work)
        verdict, reasons = bv.run_deterministic_checks(self.fx.work, "master", "agent/unique2", run_git, ["stale vs master: 60 commits behind"])
        self.assertEqual(verdict, "needs-work")
        self.assertEqual(reasons, ["stale vs master: 60 commits behind"])


class InertAdditions(unittest.TestCase):
    """check_inert_additions (branch_redundancy.py) against real fixture branches. Python `def`/`class` only: the
    contract filters the diff to *.py, so a JS function is never judged."""

    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)

    def branch_with(self, name, files):
        self.fx.branch_from_master(name)
        for fname, text in files.items():
            self.fx.write(fname, text)
        self.fx.commit("add")
        self.fx.push(name)

    def inert(self, branch):
        git(["fetch", "origin", "--prune"], self.fx.work)
        return br.check_inert_additions(run_git, self.fx.work, "master", branch)

    def test_inert_only_branch_is_needs_work_naming_the_functions(self):
        self.branch_with("agent/inert", {"helpers.py": "def helper_a():\n    return 1\n\n\ndef helper_b():\n    return 2\n"})
        result = self.inert("agent/inert")
        self.assertIsNotNone(result)
        verdict, reasons = result
        self.assertEqual(verdict, "needs-work")
        self.assertIn("helper_a", " ".join(reasons))
        self.assertIn("helper_b", " ".join(reasons))

    def test_helper_added_and_called_from_existing_code_is_not_flagged(self):
        self.branch_with("agent/used", {"lib.py": "def used_one():\n    return 1\n", "caller.py": "from lib import used_one\n\nprint(used_one())\n"})
        self.assertIsNone(self.inert("agent/used"))

    def test_a_decorated_route_handler_is_not_flagged(self):
        # 2026-12-04: a Flask route handler is registered by its decorator and never called by name.
        self.branch_with("agent/route", {"routes.py": "from flask import Blueprint\nbp = Blueprint('x', __name__)\n\n\n@bp.route('/x.json')\ndef x_json():\n    return {}\n"})
        self.assertIsNone(self.inert("agent/route"))

    def test_an_undecorated_uncalled_function_next_to_a_route_is_still_inert(self):
        self.branch_with("agent/route2", {"routes2.py": "def lonely():\n    return 1\n"})
        result = self.inert("agent/route2")
        self.assertIsNotNone(result)
        self.assertIn("lonely", " ".join(result[1]))

    def test_helper_referenced_only_from_a_test_file_is_still_inert(self):
        self.branch_with("agent/testonly", {"lib.py": "def only_tested():\n    return 1\n", "test_lib.py": "from lib import only_tested\n\n\ndef test_it():\n    only_tested()\n"})
        result = self.inert("agent/testonly")
        self.assertIsNotNone(result)
        self.assertEqual(result[0], "needs-work")
        self.assertIn("only_tested", " ".join(result[1]))

    def test_helper_referenced_only_in_all_is_still_inert(self):
        self.branch_with("agent/exported", {"lib.py": "def helper_c():\n    return 1\n\n\n__all__ = [\"helper_c\"]\n"})
        result = self.inert("agent/exported")
        self.assertIsNotNone(result)
        self.assertEqual(result[0], "needs-work")
        self.assertIn("helper_c", " ".join(result[1]))

    def test_helper_listed_in_a_multiline_all_is_still_inert(self):
        self.branch_with("agent/multiexport", {"lib.py": "def helper_d():\n    return 1\n\n\n__all__ = [\n    \"helper_d\",\n    \"other\",\n]\n"})
        result = self.inert("agent/multiexport")
        self.assertIsNotNone(result)
        self.assertEqual(result[0], "needs-work")
        self.assertIn("helper_d", " ".join(result[1]))

    def test_mixed_branch_is_not_flagged(self):
        self.branch_with("agent/mixed", {"lib.py": "def used_one():\n    return 1\n\n\ndef unused_two():\n    return 2\n", "caller.py": "from lib import used_one\n\nused_one()\n"})
        self.assertIsNone(self.inert("agent/mixed"))

    def test_branch_adding_no_functions_is_not_flagged(self):
        self.branch_with("agent/consts", {"config.py": "LIMIT = 5\nNAME = \"x\"\n", "notes.txt": "just text\n"})
        self.assertIsNone(self.inert("agent/consts"))

    def test_python_def_alongside_js_function_judges_only_the_python_def(self):
        # Open decision: the contract is .py-only, so the JS function is never detected. See report.
        self.branch_with("agent/pyjs", {"helpers.py": "def py_helper():\n    return 1\n", "widget.js": "function js_helper() {\n  return 1;\n}\n"})
        result = self.inert("agent/pyjs")
        self.assertIsNotNone(result)
        text = " ".join(result[1])
        self.assertIn("py_helper", text)
        self.assertNotIn("js_helper", text)

    def test_js_only_addition_is_not_judged(self):
        self.branch_with("agent/jsonly", {"widget.js": "function js_helper() {\n  return 1;\n}\n"})
        self.assertIsNone(self.inert("agent/jsonly"))


class StoreAndStaleness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name)

    def test_round_trip(self):
        bv.record_verdict(self.q, "agent/x", "sha1", "merge", ["reviewed"], "manual")
        v = bv.get_verdict(self.q, "agent/x", "sha1")
        self.assertEqual((v["verdict"], v["reasons"], v["source"], v["stale"]), ("merge", ["reviewed"], "manual", False))
        self.assertTrue(v["verifiedAt"])

    def test_verdict_for_an_older_sha_reads_back_stale_and_unverified(self):
        bv.record_verdict(self.q, "agent/x", "old", "merge", ["reviewed"], "chat")
        v = bv.get_verdict(self.q, "agent/x", "new")
        self.assertIsNone(v["verdict"])
        self.assertTrue(v["stale"])
        self.assertEqual(v["reasons"], ["verdict is for an older commit"])

    def test_no_verdict_is_plain_unverified(self):
        v = bv.get_verdict(self.q, "agent/none", "s")
        self.assertEqual((v["verdict"], v["stale"]), (None, False))

    def test_bad_verdict_and_source_are_rejected(self):
        with self.assertRaises(ValueError):
            bv.record_verdict(self.q, "agent/x", "s", "ship-it", [], "manual")
        with self.assertRaises(ValueError):
            bv.record_verdict(self.q, "agent/x", "s", "merge", [], "vibes")
        with self.assertRaises(ValueError):
            bv.record_verdict(self.q, "agent/x", "s", "merge", "not-a-list", "manual")

    def test_deterministic_never_overwrites_chat_or_manual_for_the_same_sha(self):
        bv.record_verdict(self.q, "agent/x", "s", "merge", ["human said so"], "manual")
        rec, written = bv.record_verdict(self.q, "agent/x", "s", "discard", ["cherry"], "deterministic")
        self.assertFalse(written)
        self.assertEqual(bv.get_verdict(self.q, "agent/x", "s")["verdict"], "merge")

    def test_manual_does_overwrite_deterministic(self):
        bv.record_verdict(self.q, "agent/x", "s", "discard", ["cherry"], "deterministic")
        bv.record_verdict(self.q, "agent/x", "s", "merge", ["actually fine"], "manual")
        self.assertEqual(bv.get_verdict(self.q, "agent/x", "s")["verdict"], "merge")

    def test_worker_is_a_known_source_and_never_overwrites_chat_or_manual_for_the_same_sha(self):
        for human in ("chat", "manual"):
            bv.record_verdict(self.q, "agent/x", "s", "merge", ["human said so"], human)
            rec, written = bv.record_verdict(self.q, "agent/x", "s", "needs-work", ["automated"], "worker")
            self.assertFalse(written)
            self.assertEqual((rec["source"], bv.get_verdict(self.q, "agent/x", "s")["verdict"]), (human, "merge"))
        self.assertIn("worker", bv.SOURCES)

    def test_worker_overwrites_deterministic_and_an_older_worker_verdict_but_deterministic_never_overwrites_worker(self):
        bv.record_verdict(self.q, "agent/x", "s", "discard", ["cherry"], "deterministic")
        rec, written = bv.record_verdict(self.q, "agent/x", "s", "merge", ["tests pass"], "worker")
        self.assertTrue(written)
        self.assertEqual(bv.get_verdict(self.q, "agent/x", "s")["source"], "worker")
        rec, written = bv.record_verdict(self.q, "agent/x", "s", "needs-work", ["now conflicts"], "worker")
        self.assertTrue(written)
        self.assertEqual(bv.get_verdict(self.q, "agent/x", "s")["verdict"], "needs-work")
        rec, written = bv.record_verdict(self.q, "agent/x", "s", "discard", ["cherry again"], "deterministic")
        self.assertFalse(written)
        self.assertEqual(bv.get_verdict(self.q, "agent/x", "s")["source"], "worker")

    def test_manual_overwrites_a_worker_verdict_and_clear_never_removes_it(self):
        bv.record_verdict(self.q, "agent/a", "s", "merge", ["automated"], "worker")
        self.assertFalse(bv.clear_verdict(self.q, "agent/a", "s"))
        bv.record_verdict(self.q, "agent/a", "s", "needs-work", ["I looked"], "manual")
        self.assertEqual(bv.get_verdict(self.q, "agent/a", "s")["source"], "manual")

    def test_clear_only_removes_deterministic(self):
        bv.record_verdict(self.q, "agent/a", "s", "discard", [], "deterministic")
        bv.record_verdict(self.q, "agent/b", "s", "merge", [], "chat")
        self.assertTrue(bv.clear_verdict(self.q, "agent/a", "s"))
        self.assertFalse(bv.clear_verdict(self.q, "agent/b", "s"))
        self.assertEqual(bv.get_verdict(self.q, "agent/b", "s")["verdict"], "merge")

    def test_store_is_pruned_to_recent_shas(self):
        for i in range(bv._KEEP_SHAS + 3):
            bv.record_verdict(self.q, "agent/x", f"sha{i}", "discard", [], "deterministic")
        self.assertEqual(len(bv.load_verdicts(self.q)["agent/x"]), bv._KEEP_SHAS)

    def test_human_hold_on_oldest_head_survives_pruning(self):
        bv.record_verdict(self.q, "agent/h", "old", "hold", ["waiting on hub"], "chat")
        for i in range(bv._KEEP_SHAS + 3):
            bv.record_verdict(self.q, "agent/h", f"sha{i}", "discard", [], "deterministic")
        store = bv.load_verdicts(self.q)["agent/h"]
        self.assertEqual(store["old"]["verdict"], "hold")
        self.assertEqual(store["old"]["source"], "chat")
        self.assertEqual(sum(1 for r in store.values() if r["source"] == "deterministic"), bv._KEEP_SHAS)

    def test_deterministic_records_still_pruned_past_cap(self):
        for i in range(bv._KEEP_SHAS + 3):
            bv.record_verdict(self.q, "agent/d", f"sha{i}", "discard", [], "deterministic")
        store = bv.load_verdicts(self.q)["agent/d"]
        self.assertEqual(len(store), bv._KEEP_SHAS)
        self.assertNotIn("sha0", store)

    def test_corrupt_store_reads_as_empty(self):
        (self.q / bv.STORE_NAME).write_text("{not json")
        self.assertEqual(bv.load_verdicts(self.q), {})


class TaskLog(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name)
        for d in ("done", "coordinating"):
            (self.q / d).mkdir()

    def test_appends_history_event_in_appendHistoryEvent_shape_to_task_and_hub(self):
        (self.q / "done" / "t1.json").write_text(json.dumps({"id": "t1", "history": [{"stage": "x", "at": "a"}]}))
        (self.q / "coordinating" / "HUB1.json").write_text(json.dumps({"id": "HUB1"}))
        n = bv.write_task_log(self.q, "t1", "HUB1", "agent/t1", "discard", ["already on master (patch-id match)"], "deterministic")
        self.assertEqual(n, 2)
        t = json.loads((self.q / "done" / "t1.json").read_text())
        ev = t["history"][-1]
        self.assertEqual(set(ev), {"stage", "at", "detail"})
        self.assertEqual(ev["stage"], "branch-verdict")
        self.assertIn("discard", ev["detail"])
        self.assertIn("already on master", ev["detail"])
        self.assertEqual(len(t["history"]), 2)
        self.assertEqual(len(json.loads((self.q / "coordinating" / "HUB1.json").read_text())["history"]), 1)

    def test_no_owning_task_is_a_silent_noop(self):
        self.assertEqual(bv.write_task_log(self.q, "ghost", None, "agent/ghost", "merge", [], "manual"), 0)

    def test_failed_list_collects_task_ids_on_OSError(self):
        """When writing a task file raises OSError, the task id is appended to the failed list."""
        (self.q / "done" / "t1.json").write_text(json.dumps({"id": "t1", "history": []}))
        failed = []
        with mock.patch("branch_verdict_log._atomic_write_json", side_effect=OSError("disk full")):
            n = bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["conflicts"], "chat", "s", failed=failed)
        # The write should have failed, so n=0 and failed should contain "t1"
        self.assertEqual(n, 0)
        self.assertEqual(failed, ["t1"])

    def test_failed_list_collects_task_ids_on_ValueError(self):
        """When parsing a corrupt task file raises ValueError, the task id is appended to the failed list."""
        # Write corrupt JSON
        (self.q / "done" / "t1.json").write_text("{not json")
        failed = []
        n = bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["conflicts"], "chat", "s", failed=failed)
        # The parse should have failed, so n=0 and failed should contain "t1"
        self.assertEqual(n, 0)
        self.assertEqual(failed, ["t1"])

    def test_failed_list_is_not_populated_when_no_error(self):
        """When write succeeds, failed list remains empty."""
        (self.q / "done" / "t1.json").write_text(json.dumps({"id": "t1", "history": []}))
        failed = []
        n = bv.write_task_log(self.q, "t1", None, "agent/t1", "merge", ["ok"], "manual", "s", failed=failed)
        self.assertEqual(n, 1)
        self.assertEqual(failed, [])

    def test_failed_list_none_means_no_collection(self):
        """When failed is None (default), failures are logged but not collected."""
        (self.q / "done" / "t1.json").write_text("{not json")
        # Should not raise, just log a warning
        n = bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["conflicts"], "chat", "s")
        self.assertEqual(n, 0)

    def test_duplicate_history_events_are_not_deduplicated(self):
        """Current behavior: write_task_log does NOT deduplicate history events.
        Each call appends a new history entry, even if the last event matches.
        (The 'seen' set in the implementation deduplicates TASK IDS, not history events.)"""
        (self.q / "done" / "t1.json").write_text(json.dumps({"id": "t1", "history": []}))
        bv.write_task_log(self.q, "t1", None, "agent/t1", "discard", ["dup reason"], "deterministic", "s")
        bv.write_task_log(self.q, "t1", None, "agent/t1", "discard", ["dup reason"], "deterministic", "s2")
        history = json.loads((self.q / "done" / "t1.json").read_text())["history"]
        # Both calls should have appended, even though the event is the same
        self.assertEqual(len(history), 2)
        self.assertEqual(history[0]["detail"], history[1]["detail"])


class PriorVerdictOnTask(unittest.TestCase):
    """write_task_log stamps promptContext.priorVerdict on the owning TASK so a redraft is shown a human
    needs-work verdict (both requeue paths carry promptContext over verbatim)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name)
        for d in ("done", "coordinating", "adhoc"):
            (self.q / d).mkdir()

    def _task(self, d="done", tid="t1", **extra):
        rec = {"id": tid, "history": [], "promptContext": {"rawText": "the ask"}, **extra}
        (self.q / d / f"{tid}.json").write_text(json.dumps(rec))

    def _read(self, d="done", tid="t1"):
        return json.loads((self.q / d / f"{tid}.json").read_text())

    def test_chat_needs_work_stamps_full_reasons_beyond_the_400_char_history_detail(self):
        self._task()
        long_reason = "pick(obj: Record<string, unknown>, keys) returns unknown -> 6 new TS errors; " + "x" * 450
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", [long_reason, "second"], "chat", "abc123")
        t = self._read()
        pv = t["promptContext"]["priorVerdict"]
        self.assertEqual(pv["verdict"], "needs-work")
        self.assertEqual(pv["source"], "chat")
        self.assertEqual(pv["sha"], "abc123")
        self.assertEqual(pv["branch"], "agent/t1")
        self.assertEqual(pv["reasons"], [long_reason, "second"])
        self.assertGreater(len(pv["reasons"][0]), 400)  # the history event's detail is cut at 400; this is not
        self.assertEqual(t["promptContext"]["rawText"], "the ask")  # the rest of promptContext is untouched

    def test_manual_needs_work_also_stamps(self):
        self._task()
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["fix it"], "manual", "s")
        self.assertEqual(self._read()["promptContext"]["priorVerdict"]["source"], "manual")

    def test_hub_record_never_gets_a_prior_verdict(self):
        self._task()
        (self.q / "coordinating" / "HUB1.json").write_text(json.dumps({"id": "HUB1", "promptContext": {"rawText": "hub"}}))
        n = bv.write_task_log(self.q, "t1", "HUB1", "agent/t1", "needs-work", ["fix it"], "chat", "s")
        self.assertEqual(n, 2)
        self.assertIn("priorVerdict", self._read()["promptContext"])
        self.assertNotIn("priorVerdict", json.loads((self.q / "coordinating" / "HUB1.json").read_text())["promptContext"])

    def test_deterministic_and_discard_verdicts_do_not_stamp(self):
        self._task()
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["conflicts with main"], "deterministic", "s")
        bv.write_task_log(self.q, "t1", None, "agent/t1", "discard", ["already on master"], "deterministic", "s")
        bv.write_task_log(self.q, "t1", None, "agent/t1", "discard", ["superseded by X"], "chat", "s")
        self.assertNotIn("priorVerdict", self._read()["promptContext"])
        self.assertEqual(len(self._read()["history"]), 3)  # the history events are still written

    def test_worker_needs_work_stamps_the_prior_verdict_and_worker_merge_clears_it_but_discard_and_hold_do_not_stamp(self):
        self._task()
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["2 touched tests fail"], "worker", "s1")
        pv = self._read()["promptContext"]["priorVerdict"]
        self.assertEqual((pv["verdict"], pv["source"], pv["reasons"], pv["sha"]), ("needs-work", "worker", ["2 touched tests fail"], "s1"))
        bv.write_task_log(self.q, "t1", None, "agent/t1", "hold", ["hub unfinished"], "worker", "s2")
        bv.write_task_log(self.q, "t1", None, "agent/t1", "discard", ["already merged"], "worker", "s3")
        self.assertEqual(self._read()["promptContext"]["priorVerdict"]["reasons"], ["2 touched tests fail"])
        bv.write_task_log(self.q, "t1", None, "agent/t1", "merge", ["tests pass"], "worker", "s4")
        self.assertNotIn("priorVerdict", self._read()["promptContext"])
        self._task()
        bv.write_task_log(self.q, "t1", None, "agent/t1", "hold", ["hub unfinished"], "worker", "s5")
        self.assertNotIn("priorVerdict", self._read()["promptContext"])

    def test_deterministic_needs_work_does_not_replace_a_chat_one(self):
        self._task()
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["the human reason"], "chat", "s1")
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["stale vs master"], "deterministic", "s2")
        self.assertEqual(self._read()["promptContext"]["priorVerdict"]["reasons"], ["the human reason"])

    def test_later_chat_merge_clears_it_and_a_newer_needs_work_replaces_it(self):
        self._task()
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["first"], "chat", "s1")
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", ["second"], "chat", "s2")
        self.assertEqual(self._read()["promptContext"]["priorVerdict"]["reasons"], ["second"])
        bv.write_task_log(self.q, "t1", None, "agent/t1", "merge", ["good now"], "chat", "s3")
        self.assertNotIn("priorVerdict", self._read()["promptContext"])

    def test_caps_reason_count_and_length(self):
        self._task()
        reasons = [("r%d-" % i) + "y" * 2000 for i in range(12)]
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", reasons, "chat", "s")
        got = self._read()["promptContext"]["priorVerdict"]["reasons"]
        self.assertEqual(len(got), bv._PRIOR_VERDICT_MAX_REASONS)
        self.assertTrue(all(len(r) == bv._PRIOR_VERDICT_REASON_CHARS for r in got))

    def test_a_long_reason_keeps_its_tail_where_the_fix_usually_is(self):
        self._task()
        reason = "x" * 880 + " keep the return type `any`"  # the shape of the real 887-char arch-review-ac-50 verdict
        bv.write_task_log(self.q, "t1", None, "agent/t1", "needs-work", [reason], "chat", "s")
        self.assertEqual(self._read()["promptContext"]["priorVerdict"]["reasons"], [reason])

    def test_task_without_a_dict_prompt_context_is_logged_but_not_stamped_or_broken(self):
        (self.q / "done" / "t2.json").write_text(json.dumps({"id": "t2", "history": [], "promptContext": "text"}))
        (self.q / "done" / "t3.json").write_text(json.dumps({"id": "t3", "history": []}))
        n = bv.write_task_log(self.q, ["t2", "t3"], None, "agent/t", "needs-work", ["r"], "chat", "s")
        self.assertEqual(n, 2)
        self.assertEqual(self._read(tid="t2")["promptContext"], "text")
        self.assertNotIn("promptContext", self._read(tid="t3"))

    def test_apply_prior_verdict_reports_whether_it_changed_the_record(self):
        rec = {"promptContext": {}}
        self.assertFalse(bv.apply_prior_verdict(rec, "b", "merge", ["x"], "chat"))  # nothing to clear
        self.assertTrue(bv.apply_prior_verdict(rec, "b", "needs-work", ["x"], "chat", "s"))
        self.assertFalse(bv.apply_prior_verdict(rec, "b", "needs-work", ["y"], "deterministic", "s"))
        self.assertEqual(rec["promptContext"]["priorVerdict"]["reasons"], ["x"])


class ResolveOwner(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)

    def _branch_with_trailer(self, name, *trailers):
        self.fx.branch_from_master(name)
        self.fx.write("f.txt", "f\n")
        git(["add", "-A"], self.fx.work)
        msg = "work\n\n" + "\n".join(trailers)
        git(["commit", "-m", msg], self.fx.work)
        self.fx.push(name)
        git(["fetch", "origin", "--prune"], self.fx.work)

    def test_trailer_task_ids_are_read_from_the_branch_commits(self):
        self._branch_with_trailer("agent/decompose-x", "Task: HUB0001-02-real-id (adhoc/manual)")
        ids, hub = bv.resolve_owner(self.fx.work, "master", "agent/decompose-x", run_git, self.fx.queue, None, "decompose-x")
        self.assertEqual(ids, ["HUB0001-02-real-id", "decompose-x"])  # trailer first, branch-name fallback last
        self.assertIsNone(hub)

    def test_hub_comes_from_the_lookup_called_with_the_trailer_ids(self):
        self._branch_with_trailer("agent/decompose-x", "Task: HUB0001-02-real-id (adhoc/manual)")
        seen = {}

        def lookup(qdir, branch, ids):
            seen.update(qdir=qdir, branch=branch, ids=ids)
            return {"id": "the-hub"}
        ids, hub = bv.resolve_owner(self.fx.work, "master", "agent/decompose-x", run_git, self.fx.queue, lookup, "decompose-x")
        self.assertEqual(hub, "the-hub")
        self.assertEqual((seen["branch"], seen["ids"]), ("agent/decompose-x", ["HUB0001-02-real-id", "decompose-x"]))

    def test_a_failing_hub_lookup_or_git_log_yields_fewer_ids_never_an_exception(self):
        def boom(*a):
            raise RuntimeError("provider down")
        ids, hub = bv.resolve_owner(self.fx.work, "master", "agent/does-not-exist", run_git, self.fx.queue, boom, "fallback")
        self.assertEqual((ids, hub), (["fallback"], None))

    def test_write_task_log_accepts_a_list_dedupes_and_skips_missing(self):
        q = self.fx.queue
        (q / "done").mkdir()
        (q / "done" / "a.json").write_text(json.dumps({"id": "a"}))
        n = bv.write_task_log(q, ["a", "a", "missing"], "a", "agent/x", "merge", ["r"], "chat")
        self.assertEqual(n, 1)
        self.assertEqual(len(json.loads((q / "done" / "a.json").read_text())["history"]), 1)


class Enrich(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)

    def test_enrich_marks_dup_discard_leaves_unique_grey_and_logs_once(self):
        fx = self.fx
        fx.branch_from_master("agent/dup")
        fx.write("f.txt", "f\n")
        fx.commit("f")
        fx.push("agent/dup")
        git(["cherry-pick", "origin/agent/dup"], fx.work)
        git(["commit", "--amend", "-m", "by hand"], fx.work)
        git(["push", "origin", "master"], fx.work)
        fx.branch_from_master("agent/unique")
        fx.write("u.txt", "u\n")
        fx.commit("u")
        fx.push("agent/unique")
        git(["fetch", "origin", "--prune"], fx.work)
        (fx.queue / "done").mkdir()
        (fx.queue / "done" / "dup.json").write_text(json.dumps({"id": "dup"}))
        branches = [{"branch": "agent/dup", "taskId": "dup", "mainBranch": "master", "behind": 1},
                    {"branch": "agent/unique", "taskId": "unique", "mainBranch": "master", "behind": 1}]
        bv.enrich_branches_with_verdicts(fx.queue, fx.work, branches, run_git)
        dup, uniq = branches
        self.assertEqual((dup["verdict"], dup["source"], dup["stale"]), ("discard", "deterministic", False))
        self.assertIsNone(uniq["verdict"])
        bv.enrich_branches_with_verdicts(fx.queue, fx.work, branches, run_git)  # second build: unchanged -> not re-logged
        history = json.loads((fx.queue / "done" / "dup.json").read_text())["history"]
        self.assertEqual(len(history), 1)

    def test_enrich_logs_on_the_trailer_task_and_hub_when_branch_name_differs_from_the_record(self):
        fx = self.fx
        fx.branch_from_master("agent/dup")
        fx.write("f.txt", "f\n")
        git(["add", "-A"], fx.work)
        git(["commit", "-m", "f\n\nTask: HUB0009-01-the-real-task (adhoc/manual)"], fx.work)
        fx.push("agent/dup")
        git(["cherry-pick", "origin/agent/dup"], fx.work)
        git(["commit", "--amend", "-m", "by hand"], fx.work)
        git(["push", "origin", "master"], fx.work)
        git(["fetch", "origin", "--prune"], fx.work)
        (fx.queue / "done").mkdir()
        (fx.queue / "coordinating").mkdir()
        (fx.queue / "done" / "HUB0009-01-the-real-task.json").write_text(json.dumps({"id": "HUB0009-01-the-real-task"}))
        (fx.queue / "coordinating" / "the-hub.json").write_text(json.dumps({"id": "the-hub"}))
        branches = [{"branch": "agent/dup", "taskId": "dup", "mainBranch": "master", "behind": 1}]
        bv.enrich_branches_with_verdicts(fx.queue, fx.work, branches, run_git, hub_lookup=lambda q, b, ids: {"id": "the-hub"})
        self.assertEqual(branches[0]["verdict"], "discard")
        for f in ("done/HUB0009-01-the-real-task.json", "coordinating/the-hub.json"):
            events = [h for h in json.loads((fx.queue / f).read_text()).get("history", []) if h["stage"] == "branch-verdict"]
            self.assertEqual(len(events), 1, f)

    def test_enrich_respects_a_manual_verdict_for_the_same_head(self):
        fx = self.fx
        fx.branch_from_master("agent/unique")
        fx.write("u.txt", "u\n")
        fx.commit("u")
        fx.push("agent/unique")
        git(["fetch", "origin", "--prune"], fx.work)
        bv.record_verdict(fx.queue, "agent/unique", fx.sha("agent/unique"), "merge", ["read it, fine"], "manual")
        b = [{"branch": "agent/unique", "taskId": "unique", "mainBranch": "master", "behind": 999}]  # would be yellow deterministically
        bv.enrich_branches_with_verdicts(fx.queue, fx.work, b, run_git)
        self.assertEqual((b[0]["verdict"], b[0]["source"]), ("merge", "manual"))

    def _far_behind(self, conflict=False):
        fx = self.fx
        fx.branch_from_master("agent/far")
        fx.write("shared.txt" if conflict else "far.txt", "branch side\n")
        fx.commit("far")
        fx.push("agent/far")
        if conflict:
            fx.write("shared.txt", "master side\n")
            fx.commit("master moved")
            git(["push", "origin", "master"], fx.work)
        git(["fetch", "origin", "--prune"], fx.work)
        (fx.queue / "done").mkdir()
        (fx.queue / "done" / "far.json").write_text(json.dumps({"id": "far"}))

    def _scan_far(self, behind, runner=run_git):
        """One scan of agent/far; returns (row, marker as Reasons.of sees it)."""
        import branch_reverify
        seen, real = [], branch_reverify.annotate_reverify
        def spy(branches, *a, **k):
            seen.append(branches[0].get("reverify"))
            return real(branches, *a, **k)
        row = {"branch": "agent/far", "taskId": "far", "mainBranch": "master", "behind": behind}
        with mock.patch.object(branch_reverify, "annotate_reverify", spy):
            bv.enrich_branches_with_verdicts(self.fx.queue, self.fx.work, [row], runner)
        return row, seen[0]

    def _far_files(self):
        return {str(p): p.read_bytes() for p in sorted(self.fx.queue.rglob("*")) if p.is_file() and p.suffix != ".lock"}

    def test_age_alone_is_not_needs_work_and_sets_the_marker(self):
        self._far_behind()
        row, marker = self._scan_far(60)
        self.assertIsNone(row["verdict"])
        self.assertEqual(marker, bv.REVERIFY_BEHIND_TEXT)
        self.assertIsNone(self._scan_far(50)[1])

    def test_an_old_age_only_verdict_is_cleared_and_later_scans_write_nothing(self):
        self._far_behind()
        bv.record_verdict(self.fx.queue, "agent/far", self.fx.sha("agent/far"), "needs-work", ["stale vs master: 60 commits behind"], "deterministic")
        self.assertIsNone(self._scan_far(60)[0]["verdict"])
        before = self._far_files()
        self._scan_far(61)
        self.assertEqual(self._far_files(), before)

    def test_a_conflict_past_the_limit_is_the_only_reason_and_is_recorded_once(self):
        self._far_behind(conflict=True)
        row, marker = self._scan_far(60)
        self.assertEqual((row["verdict"], row["reasons"]), ("needs-work", ["conflicts with master on: shared.txt"]))
        self.assertIsNone(marker)
        before = self._far_files()
        self._scan_far(61)
        self.assertEqual(self._far_files(), before)

    def test_a_merge_test_that_cannot_run_is_said_past_the_limit_only(self):
        self._far_behind()
        def broken(args, cwd):
            if args[:1] == ["merge-tree"]:
                raise RuntimeError("fatal: cannot read tree")
            return run_git(args, cwd)
        self.assertIsNone(self._scan_far(10, broken)[0]["verdict"])
        row, marker = self._scan_far(60, broken)
        self.assertEqual((row["verdict"], row["reasons"]), ("needs-work", ["merge test with master could not run"]))
        self.assertIsNone(marker)

    def test_a_clean_branch_past_the_limit_lands_in_needs_reverify_and_is_not_merge_ready(self):
        self._far_behind()
        row, _ = self._scan_far(60)
        self.assertIsNone(row["verdict"])  # no worker merge verdict on this SHA: not merge-ready, not Ready to merge
        self.assertEqual(row["reverify"]["reasons"], [bv.REVERIFY_BEHIND_TEXT])
        self.assertNotIn("needs-work", json.dumps(bv.load_verdicts(self.fx.queue)))

    def test_under_the_limit_a_clean_branch_carries_no_reverify(self):
        self._far_behind()
        row, _ = self._scan_far(50)
        self.assertIsNone(row["verdict"])
        self.assertNotIn("reverify", row)

    def test_reasons_that_differ_only_in_a_count_compare_equal(self):
        n = bv.normalize_reasons
        self.assertEqual(n(["stale vs master: 152 commits behind"]), n(["stale vs master: 1 commit behind"]))
        self.assertEqual(n(["verified 5 h ago, 3 commits behind master"]), n(["verified 9 days ago, 80 commits behind master"]))
        self.assertNotEqual(n(["conflicts with master on: a.js"]), n(["conflicts with master on: b.js"]))

    def test_new_commit_makes_the_old_verdict_stale(self):
        fx = self.fx
        fx.branch_from_master("agent/unique")
        fx.write("u.txt", "u\n")
        fx.commit("u")
        fx.push("agent/unique")
        git(["fetch", "origin", "--prune"], fx.work)
        bv.record_verdict(fx.queue, "agent/unique", fx.sha("agent/unique"), "merge", ["read it"], "chat")
        fx.branch_from_master("agent/unique")
        fx.write("u.txt", "u\nmore\n")
        fx.commit("second commit")
        fx.push("agent/unique")
        git(["fetch", "origin", "--prune"], fx.work)
        b = [{"branch": "agent/unique", "taskId": "unique", "mainBranch": "master", "behind": 0}]
        bv.enrich_branches_with_verdicts(fx.queue, fx.work, b, run_git)
        self.assertIsNone(b[0]["verdict"])
        self.assertTrue(b[0]["stale"])
        self.assertEqual(b[0]["reasons"], ["verdict is for an older commit"])


class EnrichWithFailures(unittest.TestCase):
    """Tests for enrich_branches_with_verdicts failure handling: failed list collection and warning logging."""

    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.cleanup)

    def test_enrich_logs_warning_when_task_log_write_fails(self):
        """When write_task_log fails (e.g., corrupt task file), enrich_branches_with_verdicts logs a warning with failed ids."""
        fx = self.fx
        # Create a redundant branch (will be marked discard)
        fx.branch_from_master("agent/dup")
        fx.write("f.txt", "f\n")
        fx.commit("f")
        fx.push("agent/dup")
        git(["cherry-pick", "origin/agent/dup"], fx.work)
        git(["commit", "--amend", "-m", "by hand"], fx.work)
        git(["push", "origin", "master"], fx.work)
        git(["fetch", "origin", "--prune"], fx.work)
        (fx.queue / "done").mkdir()
        # Write a corrupt task file to trigger ValueError
        (fx.queue / "done" / "dup.json").write_text("{not json")
        branches = [{"branch": "agent/dup", "taskId": "dup", "mainBranch": "master", "behind": 1}]
        # Capture warnings
        with mock.patch("branch_verdicts.logger") as mock_logger:
            bv.enrich_branches_with_verdicts(fx.queue, fx.work, branches, run_git)
            # Check that a warning was logged with "failed ids"
            warnings = [call for call in mock_logger.warning.call_args_list if "failed ids" in str(call)]
            self.assertTrue(len(warnings) > 0, "Expected a warning with 'failed ids'")
            self.assertIn("dup", str(warnings[0]))  # The failed task id should be in the warning

    def test_enrich_continues_after_task_log_failure(self):
        """When one task log write fails, enrich_branches_with_verdicts continues processing other branches."""
        fx = self.fx
        fx.branch_from_master("agent/fail")
        fx.write("f.txt", "f\n")
        fx.commit("f")
        fx.push("agent/fail")
        fx.branch_from_master("agent/ok")
        fx.write("o.txt", "o\n")
        fx.commit("o")
        fx.push("agent/ok")
        git(["fetch", "origin", "--prune"], fx.work)
        (fx.queue / "done").mkdir()
        # Write a corrupt task file for the first branch
        (fx.queue / "done" / "fail.json").write_text("{not json")
        # Write a valid task file for the second branch
        (fx.queue / "done" / "ok.json").write_text(json.dumps({"id": "ok"}))
        branches = [
            {"branch": "agent/fail", "taskId": "fail", "mainBranch": "master", "behind": 1},
            {"branch": "agent/ok", "taskId": "ok", "mainBranch": "master", "behind": 1},
        ]
        # Should not raise an exception
        bv.enrich_branches_with_verdicts(fx.queue, fx.work, branches, run_git)
        # The second branch should be processed (may or may not have a verdict depending on redundancy)
        # The key assertion is that the function completes without crashing
        self.assertIn("branch", branches[1])


if __name__ == "__main__":
    unittest.main()


# --- _check_redundant_snapshot: deletions count as unique work ---
import branch_verdicts as _rs_bv

_RS_MAIN = "main"
_RS_BRANCH = "agent/triage-rescued-1"


def _rs_fake_git(branch_diff, rolling_diff):
    routes = {
        ("rev-parse", "--verify", "--quiet", f"origin/{_rs_bv.ROLLING_BRANCH}"): "sha\n",
        ("diff", "--unified=0", f"origin/{_RS_MAIN}...origin/{_RS_BRANCH}"): branch_diff,
        ("diff", "--unified=0", f"origin/{_RS_MAIN}...origin/{_rs_bv.ROLLING_BRANCH}"): rolling_diff,
    }

    def run_git(args, cwd):
        value = routes.get(tuple(args))
        if value is None:
            raise RuntimeError(f"unexpected git call: {args}")
        if isinstance(value, Exception):
            raise value
        return value

    return run_git


def _rs_check(branch_diff, rolling_diff):
    return _rs_bv._check_redundant_snapshot(_rs_fake_git(branch_diff, rolling_diff), ".", _RS_MAIN, _RS_BRANCH)


def test_redundant_snapshot_deletion_only_branch_not_discarded():
    assert _rs_check("-old line\n", "+new line\n") is None


def test_redundant_snapshot_added_and_removed_subset_discarded():
    verdict = _rs_check("+a\n-b\n", "+a\n-b\n+c\n")
    assert verdict is not None and verdict[0] == "discard"


def test_redundant_snapshot_extra_deletion_not_discarded():
    assert _rs_check("+a\n-x\n", "+a\n") is None


def test_redundant_snapshot_git_failure_returns_none():
    assert _rs_check(RuntimeError("boom"), "+a\n") is None


class SupersedeGuard(unittest.TestCase):
    """A merge may replace a person's standing needs-work or hold only by naming its exact time and giving a non-blank reason."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name)
        bv.record_verdict(self.q, "agent/s", "sha1", "needs-work", ["fix the test"], "manual")
        self.standing = bv.get_verdict(self.q, "agent/s", "sha1")

    def _merge(self, source="manual", replaces_time=None, reason=None):
        return bv.record_verdict(self.q, "agent/s", "sha1", "merge", ["ok"], source, replaces_time=replaces_time, supersede_reason=reason)

    def _still_needs_work(self):
        return bv.get_verdict(self.q, "agent/s", "sha1")["verdict"] == "needs-work"

    def test_wrong_replaced_time_is_refused(self):
        with self.assertRaises(bv.VerdictSupersedeRefused):
            self._merge(replaces_time="2000-01-01T00:00:00Z", reason="fixed")
        self.assertTrue(self._still_needs_work())

    def test_missing_replaced_time_is_refused(self):
        with self.assertRaises(bv.VerdictSupersedeRefused):
            self._merge(reason="fixed")
        self.assertTrue(self._still_needs_work())

    def test_exact_time_with_reason_is_allowed(self):
        rec, written = self._merge(replaces_time=self.standing["verifiedAt"], reason="fixed")
        self.assertTrue(written)
        self.assertEqual(rec["verdict"], "merge")

    def test_whitespace_only_reason_is_refused_even_with_exact_time(self):
        with self.assertRaises(bv.VerdictSupersedeRefused):
            self._merge(replaces_time=self.standing["verifiedAt"], reason="   ")
        self.assertTrue(self._still_needs_work())

    def test_non_human_source_is_refused_even_with_exact_time_and_reason(self):
        for source in ("deterministic", "worker"):
            with self.subTest(source=source):
                with self.assertRaises(bv.VerdictSupersedeRefused):
                    self._merge(source, replaces_time=self.standing["verifiedAt"], reason="fixed")
        self.assertTrue(self._still_needs_work())

    def test_history_names_the_replaced_verdict_first(self):
        prior = {"verdict": "needs-work", "verifiedAt": "T0", "source": "manual", "reasons": ["bad one", "bad two"]}
        out = bv.history_reasons(["note"], "merge", prior, "it is fixed")
        self.assertEqual(out[0], "replaced needs-work verdict from T0 (manual), because: it is fixed -- it said: bad one; bad two")
        self.assertEqual(out[1:], ["note"])

    def test_history_is_unchanged_for_a_non_merge_verdict(self):
        prior = {"verdict": "needs-work", "verifiedAt": "T0", "source": "manual", "reasons": ["bad"]}
        self.assertEqual(bv.history_reasons(["note"], "hold", prior, "why"), ["note"])
        self.assertEqual(bv.history_reasons(["note"], "needs-work", prior, "why"), ["note"])

    def test_check_supersede_refuses_a_parked_human_needs_work_until_its_time_is_named(self):
        import branch_verdicts_pending as bvp
        bvp.store_pending_verdict(self.q, "agent/p", "sha9", "needs-work", ["parked defect"], "manual")
        parked = bvp.get_pending_verdict(self.q, "agent/p")
        with self.assertRaises(bv.VerdictSupersedeRefused):
            bv.check_supersede(self.q, "agent/p", "sha9", "merge", "manual")
        bv.check_supersede(self.q, "agent/p", "sha9", "merge", "manual", replaces_time=parked["parkedAt"], supersede_reason="fixed")

    def test_check_supersede_refuses_a_non_human_source_over_a_parked_human_needs_work(self):
        import branch_verdicts_pending as bvp
        bvp.store_pending_verdict(self.q, "agent/n", "sha8", "needs-work", ["parked defect"], "manual")
        parked = bvp.get_pending_verdict(self.q, "agent/n")
        for source in ("deterministic", "worker"):
            with self.subTest(source=source):
                with self.assertRaises(bv.VerdictSupersedeRefused):
                    bv.check_supersede(self.q, "agent/n", "sha8", "merge", source, replaces_time=parked["parkedAt"], supersede_reason="fixed")

    def test_check_supersede_ignores_a_parked_verdict_for_a_different_head(self):
        # Mutant check (M5): dropping the headSha == sha condition would refuse this merge, so the parked needs-work for sha7 must not block sha6.
        import branch_verdicts_pending as bvp
        bvp.store_pending_verdict(self.q, "agent/m", "sha7", "needs-work", ["parked defect"], "manual")
        bv.check_supersede(self.q, "agent/m", "sha6", "merge", "manual")

