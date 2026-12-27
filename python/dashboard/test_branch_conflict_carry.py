"""Tests for branch_conflict_carry: the conflict answer of an unmerged branch is carried while main moves without touching the branch's files, and checked again when it can have changed.

Run: python -m unittest python.dashboard.test_branch_conflict_carry -v   (from the repo root)
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import branch_conflict_carry as cc  # noqa: E402

CLEAN = {"willConflict": False, "conflictFiles": [], "checked": True}
CONFLICT = {"willConflict": True, "conflictFiles": ["src/a.js"], "checked": True}
FAILED = {"willConflict": None, "conflictFiles": [], "checked": False}


class Fx:
    """A fake repo: what main changed between two commits, and the files each branch tip changes."""

    def __init__(self, moves=None, files=None, results=None):
        self.moves = moves or {}
        self.files = files or {}
        self.results = list(results or [CLEAN])
        self.checks = 0
        self.git_calls = []

    def run_git(self, args, cwd):
        self.git_calls.append(tuple(args))
        if args[:3] == ["diff", "--name-only", "--no-renames"] and len(args) == 5:
            value = self.moves.get((args[3], args[4]))
        else:
            value = self.files.get(args[3].split("...")[1])
        if value is None:
            raise RuntimeError("git failed")
        return "\n".join(value) + "\n"

    def check(self):
        self.checks += 1
        r = self.results[min(self.checks, len(self.results)) - 1]
        return {**r, "conflictFiles": list(r["conflictFiles"])}   # a fresh answer each time, as the real check gives

    def ask(self, base, head="h1", branch="agent/x", repo="/r"):
        return cc.conflict_answer(repo, branch, base, head, check=self.check, run_git=self.run_git)


class CarryRules(unittest.TestCase):
    def setUp(self):
        cc.Carry.reset()

    def test_first_ask_runs_the_real_check_and_the_same_commits_never_run_it_again(self):
        fx = Fx(files={"h1": ["src/a.js"]})
        self.assertEqual(fx.ask("b1"), CLEAN)
        self.assertEqual(fx.ask("b1"), CLEAN)
        self.assertEqual(fx.checks, 1)
        self.assertEqual(fx.git_calls, [])

    def test_main_moves_without_touching_the_branch_files_the_answer_is_carried(self):
        fx = Fx(moves={("b1", "b2"): ["docs/x.md", "src/other.js"], ("b2", "b3"): ["python/y.py"]}, files={"h1": ["src/a.js", "src/a.test.js"]}, results=[CONFLICT])
        self.assertEqual(fx.ask("b1"), CONFLICT)
        self.assertEqual(fx.ask("b2"), CONFLICT)
        self.assertEqual(fx.ask("b3"), CONFLICT)
        self.assertEqual(fx.checks, 1)
        self.assertEqual(cc.Carry.counts, {"checked": 1, "carried": 2, "shared": 0})

    def test_main_changes_a_file_the_branch_changes_the_real_check_runs_again(self):
        fx = Fx(moves={("b1", "b2"): ["src/a.js"]}, files={"h1": ["src/a.js"]}, results=[CLEAN, CONFLICT])
        self.assertEqual(fx.ask("b1"), CLEAN)
        self.assertEqual(fx.ask("b2"), CONFLICT)
        self.assertEqual(fx.checks, 2)

    def test_a_path_above_or_below_a_branch_file_counts_as_touching_it(self):
        for moved, mine in ((["src/a"], ["src/a/b.js"]), (["src/a/b.js"], ["src/a"])):
            cc.Carry.reset()
            fx = Fx(moves={("b1", "b2"): moved}, files={"h1": mine})
            fx.ask("b1"); fx.ask("b2")
            self.assertEqual(fx.checks, 2, (moved, mine))
        cc.Carry.reset()
        fx = Fx(moves={("b1", "b2"): ["src/ab.js"]}, files={"h1": ["src/a"]})   # a name that merely starts the same is not above or below
        fx.ask("b1"); fx.ask("b2")
        self.assertEqual(fx.checks, 1)

    def test_a_change_to_gitattributes_on_main_rechecks_every_branch(self):
        fx = Fx(moves={("b1", "b2"): [".gitattributes"]}, files={"h1": ["src/a.js"]})
        fx.ask("b1"); fx.ask("b2")
        self.assertEqual(fx.checks, 2)

    def test_a_new_branch_tip_runs_the_real_check(self):
        fx = Fx(moves={("b1", "b2"): ["docs/x.md"]}, files={"h1": ["src/a.js"], "h2": ["src/a.js"]})
        fx.ask("b1", "h1"); fx.ask("b2", "h2")
        self.assertEqual(fx.checks, 2)

    def test_a_failed_check_is_never_remembered_or_carried(self):
        fx = Fx(moves={("b1", "b2"): ["docs/x.md"]}, files={"h1": ["src/a.js"]}, results=[FAILED, CLEAN])
        self.assertEqual(fx.ask("b1"), FAILED)
        self.assertEqual(fx.ask("b1"), CLEAN)        # asked again at the same commits: checked again
        self.assertEqual(fx.checks, 2)
        fx2 = Fx(moves={("b1", "b2"): ["docs/x.md"]}, files={"h1": ["src/a.js"]}, results=[CLEAN, FAILED, CLEAN])
        cc.Carry.reset()
        fx2.ask("b1"); fx2.moves[("b1", "b2")] = ["src/a.js"]
        self.assertEqual(fx2.ask("b2"), FAILED)       # main touched the file, the recheck failed
        self.assertEqual(fx2.ask("b2"), CLEAN)        # so nothing was kept: it is checked again
        self.assertEqual(fx2.checks, 3)

    def test_an_unreadable_git_answer_means_run_the_real_check(self):
        fx = Fx(moves={}, files={"h1": ["src/a.js"]})          # main's move cannot be read
        fx.ask("b1"); fx.ask("b2")
        self.assertEqual(fx.checks, 2)
        cc.Carry.reset()
        fx = Fx(moves={("b1", "b2"): ["docs/x.md"]}, files={})  # the branch's files cannot be read
        fx.ask("b1"); fx.ask("b2")
        self.assertEqual(fx.checks, 2)

    def test_missing_commit_ids_always_run_the_real_check(self):
        fx = Fx()
        fx.ask("", "h1"); fx.ask("", "h1"); fx.ask("b1", ""); fx.ask("b1", "")
        self.assertEqual(fx.checks, 4)

    def test_one_diff_of_main_serves_every_branch_and_branches_do_not_share_answers(self):
        fx = Fx(moves={("b1", "b2"): ["src/a.js"]}, files={"h1": ["src/a.js"], "h9": ["src/z.js"]})
        fx.ask("b1", "h1", "agent/x"); fx.ask("b1", "h9", "agent/z")
        fx.ask("b2", "h1", "agent/x"); fx.ask("b2", "h9", "agent/z")
        self.assertEqual(fx.checks, 3)                                        # x is rechecked, z is carried
        self.assertEqual(sum(1 for c in fx.git_calls if c[3:] == ("b1", "b2")), 1)
        fx.ask("b2", "h1", "agent/x", repo="/other")                          # the same branch name at the same commits in another repo is its own entry
        self.assertEqual(fx.checks, 4)

    def test_the_caller_cannot_change_the_remembered_answer(self):
        fx = Fx(files={"h1": ["src/a.js"]}, results=[CONFLICT])
        first = fx.ask("b1"); first["conflictFiles"].append("tampered"); first["willConflict"] = False
        second = fx.ask("b1")
        self.assertEqual(second, CONFLICT)
        second["conflictFiles"].append("tampered"); second["willConflict"] = False
        self.assertEqual(fx.ask("b1"), CONFLICT)
        self.assertEqual(fx.checks, 1)


class ResetsWithTheMemo(unittest.TestCase):
    def test_resetting_the_branch_memo_empties_the_carried_answers(self):
        import branch_git_memo
        cc.Carry.reset()
        fx = Fx(files={"h1": ["src/a.js"]})
        fx.ask("b1"); fx.ask("b1")
        self.assertEqual(fx.checks, 1)
        branch_git_memo.reset()
        fx.ask("b1")
        self.assertEqual(fx.checks, 2)
        self.assertEqual(cc.Carry.counts, {"checked": 1, "carried": 0, "shared": 0})


class OneCheckAtATime(unittest.TestCase):
    """Several requests asking about the same branch at the same commits share ONE real check."""

    def setUp(self):
        cc.Carry.reset()

    def run_together(self, n, check, key=lambda i: ("b1", "h1", "agent/x")):
        import threading
        out = [None] * n
        def ask(i):
            base, head, branch = key(i)
            out[i] = cc.conflict_answer("/r", branch, base, head, check=check, run_git=lambda a, c: "")
        threads = [threading.Thread(target=ask, args=(i,)) for i in range(n)]
        for t in threads: t.start()
        return threads, out

    def test_eight_callers_one_check_and_all_get_its_answer(self):
        import threading
        started, release, calls = threading.Event(), threading.Event(), []
        def check():
            calls.append(1); started.set(); release.wait(5)
            return {"willConflict": True, "conflictFiles": ["src/a.js"], "checked": True}
        threads, out = self.run_together(8, check)
        self.assertTrue(started.wait(5))
        import time; time.sleep(0.2)                     # the other seven have arrived and are waiting
        release.set()
        for t in threads: t.join(5)
        self.assertEqual(len(calls), 1)
        self.assertEqual(out, [CONFLICT] * 8)
        self.assertEqual((cc.Carry.counts["checked"], cc.Carry.counts["shared"]), (1, 7))
        self.assertEqual(cc.Carry.in_flight, {})
        out[0]["conflictFiles"].append("tampered")
        self.assertEqual(out[1], CONFLICT, "each caller has its own copy")

    def test_different_branches_are_checked_side_by_side(self):
        import threading
        barrier, calls = threading.Barrier(3, timeout=5), []
        def check():
            calls.append(1); barrier.wait()               # all three checks must be running at once to get past this
            return dict(CLEAN)
        threads, out = self.run_together(3, check, key=lambda i: ("b1", f"h{i}", f"agent/{i}"))
        for t in threads: t.join(8)
        self.assertEqual(len(calls), 3)
        self.assertEqual(out, [CLEAN] * 3)

    def test_when_the_running_check_fails_the_waiters_do_their_own_and_nothing_stays_in_flight(self):
        import threading
        started, release, calls = threading.Event(), threading.Event(), []
        def check():
            calls.append(1)
            if len(calls) == 1:
                started.set(); release.wait(5)
                raise RuntimeError("git fell over")
            return dict(CLEAN)
        errors = []
        def first():
            try: cc.conflict_answer("/r", "agent/x", "b1", "h1", check=check, run_git=lambda a, c: "")
            except RuntimeError as e: errors.append(str(e))
        t1 = threading.Thread(target=first); t1.start()
        self.assertTrue(started.wait(5))
        got = []
        t2 = threading.Thread(target=lambda: got.append(cc.conflict_answer("/r", "agent/x", "b1", "h1", check=check, run_git=lambda a, c: "")))
        t2.start()
        import time; time.sleep(0.2)
        release.set(); t1.join(5); t2.join(5)
        self.assertEqual(errors, ["git fell over"])
        self.assertEqual(got, [CLEAN])
        self.assertEqual(len(calls), 2)
        self.assertEqual(cc.Carry.in_flight, {})
        self.assertEqual(Fx(results=[CONFLICT]).ask("b1"), CONFLICT, "the failed check stored nothing, and the waiter's own answer was not stored over it")

    def test_a_waiter_gives_up_after_the_limit_and_checks_for_itself(self):
        import threading
        cc.Carry.FLIGHT_WAIT_S = 0.2
        self.addCleanup(setattr, cc.Carry, "FLIGHT_WAIT_S", 180)
        started, release, calls = threading.Event(), threading.Event(), []
        def check():
            calls.append(1)
            if len(calls) == 1:
                started.set(); release.wait(5)
            return dict(CLEAN)
        t1 = threading.Thread(target=lambda: cc.conflict_answer("/r", "agent/x", "b1", "h1", check=check, run_git=lambda a, c: "")); t1.start()
        self.assertTrue(started.wait(5))
        self.assertEqual(cc.conflict_answer("/r", "agent/x", "b1", "h1", check=check, run_git=lambda a, c: ""), CLEAN)
        self.assertEqual(len(calls), 2)
        release.set(); t1.join(5)


class SavedAcrossAReload(unittest.TestCase):
    """Store: the answers written to a file and loaded again, as after a dashboard reload."""

    def setUp(self):
        cc.Carry.reset()
        self.dir = tempfile.mkdtemp(prefix="conflict-carry-store-")
        self.file = str(Path(self.dir) / "state" / "carry.json")
        self.now = [1000.0]
        cc.Store.clock = lambda: self.now[0]
        self.addCleanup(self.restore)

    def restore(self):
        cc.Store.disable()
        cc.Store.clock = __import__("time").monotonic
        cc.Carry.reset()

    def reload(self):
        """What a reload does: memory is empty, the file is read again."""
        cc.Carry.reset()
        return cc.Store.enable(self.file)

    def test_off_by_default_nothing_is_written(self):
        from unittest import mock
        with mock.patch.object(cc.Store, "write") as write:
            fx = Fx(files={"h1": ["src/a.js"]})
            fx.ask("b1")
            self.now[0] += 60
            fx.ask("b2", "h2", "agent/other")
            cc.Store.flush()
            write.assert_not_called()
        self.assertIsNone(cc.Store.path)
        self.assertFalse(Path(self.file).exists())

    def test_an_answer_checked_before_a_reload_is_carried_after_it(self):
        self.assertEqual(cc.Store.enable(self.file), 0)
        fx = Fx(moves={("b1", "b2"): ["docs/x.md"], ("b1", "b3"): ["src/a.js"]}, files={"h1": ["src/a.js"]}, results=[CONFLICT, CLEAN])
        self.assertEqual(fx.ask("b1"), CONFLICT)
        cc.Store.flush()
        self.assertEqual(self.reload(), 1)
        self.assertEqual(fx.ask("b2"), CONFLICT)          # main moved over the reload without touching the branch: carried, no check
        self.assertEqual(fx.checks, 1)
        self.assertEqual(self.reload(), 1)
        self.assertEqual(fx.ask("b3"), CLEAN)             # main touched the file since the SAVED base: checked again
        self.assertEqual(fx.checks, 2)

    def test_writes_are_spaced_and_flush_writes_at_once(self):
        cc.Store.enable(self.file)
        fx = Fx(files={"h1": ["a"], "h2": ["b"], "h3": ["c"]})
        fx.ask("b1", "h1", "agent/1")
        self.assertFalse(Path(self.file).exists(), "the first answer came less than 5 seconds after enable")
        self.now[0] += 6
        fx.ask("b1", "h2", "agent/2")
        self.assertEqual(len(json.loads(Path(self.file).read_text())["answers"]), 2)
        fx.ask("b1", "h3", "agent/3")
        self.assertEqual(len(json.loads(Path(self.file).read_text())["answers"]), 2, "written again only after the spacing")
        cc.Store.flush()
        self.assertEqual(len(json.loads(Path(self.file).read_text())["answers"]), 3)
        self.assertEqual([p.name for p in Path(self.file).parent.iterdir()], ["carry.json"], "no temp file is left behind")

    def test_a_missing_broken_or_wrong_shaped_file_loads_nothing_and_bad_entries_are_skipped(self):
        self.assertEqual(cc.Store.enable(self.file), 0)
        Path(self.file).parent.mkdir(parents=True, exist_ok=True)
        for text in ("{ not json", "[1, 2]", json.dumps({"answers": "x"})):
            Path(self.file).write_text(text)
            self.assertEqual(self.reload(), 0, text)
        good = {"repo": "/r", "branch": "agent/x", "head": "h1", "base": "b1", "result": CLEAN}
        Path(self.file).write_text(json.dumps({"answers": [good, {**good, "branch": "agent/y", "result": FAILED}, {**good, "branch": "agent/z", "head": ""}, {"repo": "/r"}, 7]}))
        self.assertEqual(self.reload(), 1)
        fx = Fx(files={"h1": ["src/a.js"]})
        self.assertEqual(fx.ask("b1", "h1", "agent/x"), CLEAN)
        self.assertEqual(fx.checks, 0)
        fx.ask("b1", "h1", "agent/y")
        self.assertEqual(fx.checks, 1, "an answer saved as not checked is never trusted")

    def test_a_file_that_cannot_be_written_never_breaks_an_answer(self):
        cc.Store.enable(str(Path(self.dir) / "state"))     # a path that will be a directory
        Path(self.dir, "state").mkdir()
        self.now[0] += 6
        fx = Fx(files={"h1": ["src/a.js"]})
        self.assertEqual(fx.ask("b1"), CLEAN)
        self.assertEqual(fx.ask("b1"), CLEAN)
        self.assertEqual(fx.checks, 1)


class SquashedCarry(unittest.TestCase):
    """squashed_answer: the squash answer is carried while main's move touches none of the branch's files, and a None is never kept."""

    def setUp(self):
        cc.Carry.reset()
        self.dir = tempfile.mkdtemp(prefix="squash-carry-")
        self.file = str(Path(self.dir) / "carry.json")
        self.addCleanup(cc.Store.disable)
        self.addCleanup(cc.Carry.reset)

    @staticmethod
    def counting(values):
        calls = []
        def compute():
            calls.append(1)
            return values[min(len(calls), len(values)) - 1]
        return compute, calls

    @staticmethod
    def ask(fx, compute, base, head="h1", branch="agent/x"):
        return cc.squashed_answer("/r", branch, base, head, compute, fx.run_git)

    def test_same_head_and_base_compute_runs_once(self):
        fx = Fx(files={"h1": ["src/a.js"]})
        compute, calls = self.counting([True])
        self.assertTrue(self.ask(fx, compute, "b1"))
        self.assertTrue(self.ask(fx, compute, "b1"))
        self.assertEqual(len(calls), 1)

    def test_main_moves_on_a_file_the_branch_does_not_change_keeps_the_answer(self):
        fx = Fx(moves={("b1", "b2"): ["docs/x.md"]}, files={"h1": ["src/a.js"]})
        compute, calls = self.counting([True, False])
        self.assertTrue(self.ask(fx, compute, "b1"))
        self.assertTrue(self.ask(fx, compute, "b2"))
        self.assertEqual(len(calls), 1)

    def test_main_moves_on_a_file_the_branch_changes_compute_runs_again(self):
        fx = Fx(moves={("b1", "b2"): ["src/a.js"]}, files={"h1": ["src/a.js"]})
        compute, calls = self.counting([True, False])
        self.assertTrue(self.ask(fx, compute, "b1"))
        self.assertFalse(self.ask(fx, compute, "b2"))
        self.assertEqual(len(calls), 2)

    def test_a_new_head_runs_compute_again(self):
        fx = Fx(files={"h1": ["src/a.js"], "h2": ["src/b.js"]})
        compute, calls = self.counting([True, False])
        self.assertTrue(self.ask(fx, compute, "b1", "h1"))
        self.assertFalse(self.ask(fx, compute, "b1", "h2"))
        self.assertEqual(len(calls), 2)

    def test_none_is_never_kept(self):
        fx = Fx(files={"h1": ["src/a.js"]})
        compute, calls = self.counting([None, True])
        self.assertIsNone(self.ask(fx, compute, "b1"))
        self.assertTrue(self.ask(fx, compute, "b1"))
        self.assertEqual(len(calls), 2)

    def test_when_git_fails_compute_runs(self):
        def boom(args, cwd):
            raise RuntimeError("git failed")
        fx = Fx(files={"h1": ["src/a.js"]})
        compute, calls = self.counting([True, False])
        self.assertTrue(cc.squashed_answer("/r", "agent/x", "b1", "h1", compute, fx.run_git))
        self.assertFalse(cc.squashed_answer("/r", "agent/x", "b2", "h1", compute, boom))
        self.assertEqual(len(calls), 2)

    def test_the_answer_and_its_files_survive_a_write_and_a_reload(self):
        self.assertEqual(cc.Store.enable(self.file), 0)
        fx = Fx(moves={("b1", "b2"): ["docs/x.md"], ("b2", "b3"): ["docs/y.md"]}, files={"h1": ["src/a.js"]})
        compute, calls = self.counting([True])
        self.assertTrue(self.ask(fx, compute, "b1"))
        self.assertTrue(self.ask(fx, compute, "b2"))      # carried; reads the branch's files and keeps them
        cc.Store.flush()
        saved = json.loads(Path(self.file).read_text())
        self.assertEqual(saved["squashed"][0]["files"], ["src/a.js"])
        cc.Carry.reset()
        self.assertEqual(cc.Store.enable(self.file), 0)
        self.assertEqual(cc.Carry.squashed[("/r", "agent/x")]["files"], ["src/a.js"])
        self.assertTrue(self.ask(fx, compute, "b3"))
        self.assertEqual(len(calls), 1)

    def test_a_file_without_squashed_loads_as_before(self):
        Path(self.file).write_text(json.dumps({"version": 1, "answers": []}))
        self.assertEqual(cc.Store.enable(self.file), 0)
        self.assertEqual(cc.Carry.squashed, {})


class RealGit(unittest.TestCase):
    """The same rules against a real repository: main and branch commits, the real diff commands, and a real merge as the check."""

    def setUp(self):
        cc.Carry.reset()
        self.dir = tempfile.mkdtemp(prefix="conflict-carry-")
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@example.com"); self.git("config", "user.name", "t")
        self.write("a.txt", "one\n"); self.write("b.txt", "one\n")
        self.git("add", "-A"); self.git("commit", "-q", "-m", "base")
        self.git("checkout", "-q", "-b", "feature")
        self.write("a.txt", "feature\n"); self.git("commit", "-q", "-am", "feature changes a")
        self.git("checkout", "-q", "main")
        self.checks = 0

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.dir, capture_output=True, text=True, check=True).stdout.strip()

    def write(self, name, text):
        Path(self.dir, name).write_text(text)

    def run_git(self, args, cwd):
        r = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(r.stderr)
        return r.stdout

    def check(self):
        self.checks += 1
        r = subprocess.run(["git", "merge-tree", "--write-tree", "--name-only", "main", "feature"], cwd=self.dir, capture_output=True, text=True)
        return {"willConflict": r.returncode == 1, "conflictFiles": ["a.txt"] if r.returncode == 1 else [], "checked": r.returncode in (0, 1)}

    def ask(self):
        return cc.conflict_answer(self.dir, "feature", self.git("rev-parse", "main"), self.git("rev-parse", "feature"), check=self.check, run_git=self.run_git)

    def test_main_changing_another_file_carries_and_main_changing_the_same_file_rechecks_and_finds_the_conflict(self):
        self.assertEqual(self.ask()["willConflict"], False)
        self.write("b.txt", "main\n"); self.git("commit", "-q", "-am", "main changes b")
        self.assertEqual(self.ask()["willConflict"], False)
        self.assertEqual(self.checks, 1, "main touched only b.txt: no second check")
        self.write("a.txt", "main\n"); self.git("commit", "-q", "-am", "main changes a")
        self.assertEqual(self.ask(), {"willConflict": True, "conflictFiles": ["a.txt"], "checked": True})
        self.assertEqual(self.checks, 2)
        self.write("b.txt", "main again\n"); self.git("commit", "-q", "-am", "main changes b again")
        self.assertEqual(self.ask()["willConflict"], True)
        self.assertEqual(self.checks, 2, "the conflict is carried while main leaves a.txt alone")


if __name__ == "__main__":
    unittest.main()
