"""Tests for project_checkout_sync: after a merge into another project's main its checkout is fast-forwarded when that is safe, and left exactly as it is otherwise.

Run: python -m unittest python.dashboard.test_project_checkout_sync -v   (from the repo root)
"""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import project_checkout_sync as pcs  # noqa: E402


def git(args, cwd):
    return subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True, check=True).stdout


def run_git(args, cwd, timeout=30):
    r = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or r.stdout.strip())
    return r.stdout


class World:
    """A bare origin, the project's live checkout, and a second clone that plays the merger (it pushes new commits to origin/main)."""

    def __init__(self):
        root = Path(tempfile.mkdtemp(prefix="project-sync-"))
        self.origin = root / "origin.git"
        git(["init", "-q", "--bare", "-b", "main", str(self.origin)], root)
        self.live = self.clone(root / "live")
        (self.live / "a.txt").write_text("one\n")
        git(["add", "."], self.live); git(["commit", "-q", "-m", "base"], self.live); git(["push", "-q", "origin", "main"], self.live)
        self.merger = self.clone(root / "merger")

    def clone(self, path):
        git(["clone", "-q", str(self.origin), str(path)], path.parent)
        git(["config", "user.email", "t@example.com"], path); git(["config", "user.name", "t"], path)
        return path

    def merged_on_origin(self, files):
        git(["pull", "-q", "origin", "main"], self.merger)
        for name, text in files.items():
            (self.merger / name).parent.mkdir(parents=True, exist_ok=True)
            (self.merger / name).write_text(text)
        git(["add", "."], self.merger); git(["commit", "-q", "-m", "merged work"], self.merger); git(["push", "-q", "origin", "main"], self.merger)
        return git(["rev-parse", "HEAD"], self.merger).strip()

    def head(self):
        return git(["rev-parse", "HEAD"], self.live).strip()

    def sync(self, env=None):
        return pcs.sync_project_checkout(self.live, "main", run_git, env={} if env is None else env)


class SyncProjectCheckout(unittest.TestCase):
    def test_a_clean_checkout_on_main_is_fast_forwarded_to_the_merged_main(self):
        w = World(); before = w.head()
        tip = w.merged_on_origin({"src/worker.js": "new code\n", "a.txt": "two\n"})
        self.assertEqual(w.sync(), {"synced": True, "changed": True, "from": before, "to": tip, "files": 2})
        self.assertEqual(w.head(), tip)
        self.assertEqual((w.live / "src" / "worker.js").read_text(), "new code\n")
        self.assertEqual(w.sync(), {"synced": True, "changed": False, "from": tip, "to": tip, "files": 0})

    def test_untracked_files_do_not_block_it_unless_an_incoming_commit_adds_the_same_path(self):
        w = World()
        (w.live / "notes.bak").write_text("mine")
        tip = w.merged_on_origin({"src/worker.js": "new code\n"})
        self.assertTrue(w.sync()["synced"]); self.assertEqual(w.head(), tip)
        (w.live / "clash.txt").write_text("mine, untracked")
        before = w.head()
        w.merged_on_origin({"clash.txt": "theirs"})
        out = w.sync()
        self.assertEqual((out["synced"], out["reason_code"]), (False, "untracked-collision"))
        self.assertIn("clash.txt", out["reason"])
        self.assertEqual(w.head(), before)
        self.assertEqual((w.live / "clash.txt").read_text(), "mine, untracked")

    def test_a_modified_tracked_file_leaves_the_checkout_untouched(self):
        w = World(); before = w.head()
        (w.live / "a.txt").write_text("uncommitted edit\n")
        w.merged_on_origin({"src/worker.js": "new code\n"})
        out = w.sync()
        self.assertEqual((out["synced"], out["reason_code"]), (False, "tracked-dirty"))
        self.assertEqual(w.head(), before)
        self.assertEqual((w.live / "a.txt").read_text(), "uncommitted edit\n")
        self.assertFalse((w.live / "src" / "worker.js").exists())

    def test_a_checkout_on_another_branch_is_left_untouched(self):
        w = World()
        git(["checkout", "-q", "-b", "agent/in-flight"], w.live)
        before = w.head()
        w.merged_on_origin({"src/worker.js": "new code\n"})
        out = w.sync()
        self.assertEqual((out["synced"], out["reason_code"]), (False, "other-branch"))
        self.assertIn("agent/in-flight", out["reason"])
        self.assertEqual(w.head(), before)
        self.assertEqual(git(["rev-parse", "--abbrev-ref", "HEAD"], w.live).strip(), "agent/in-flight")

    def test_a_local_commit_that_origin_lacks_leaves_the_checkout_untouched(self):
        w = World()
        (w.live / "local.txt").write_text("local only\n")
        git(["add", "."], w.live); git(["commit", "-q", "-m", "local only"], w.live)
        before = w.head()
        w.merged_on_origin({"src/worker.js": "new code\n"})
        out = w.sync()
        self.assertEqual((out["synced"], out["reason_code"]), (False, "local-ahead"))
        self.assertEqual(w.head(), before)

    def test_the_off_switch_and_a_path_that_is_not_a_checkout(self):
        w = World(); before = w.head()
        w.merged_on_origin({"src/worker.js": "new code\n"})
        self.assertEqual(w.sync({"AGENT_MANAGER_SYNC_PROJECT_CHECKOUT": "off"})["reason_code"], "off")
        self.assertEqual(w.head(), before)
        out = pcs.sync_project_checkout(tempfile.mkdtemp(prefix="not-a-repo-"), "main", run_git, env={})
        self.assertEqual(out["synced"], False)
        self.assertIn(out["reason_code"], ("git-failed", "not-repo"))

    def test_it_never_raises_when_git_fails_part_way(self):
        w = World()
        w.merged_on_origin({"src/worker.js": "new code\n"})
        calls = []

        def flaky(args, cwd, timeout=30):
            calls.append(args[0])
            if args[0] == "merge":
                raise RuntimeError("fatal: disk full")
            return run_git(args, cwd)

        out = pcs.sync_project_checkout(w.live, "main", flaky, env={})
        self.assertEqual((out["synced"], out["reason_code"]), (False, "git-failed"))
        self.assertIn("disk full", out["reason"])
        self.assertNotIn("reset", calls); self.assertNotIn("checkout", calls); self.assertNotIn("stash", calls)


class SameOriginSiblings(unittest.TestCase):
    def sibling(self, w, name="am"):
        return w.clone(w.live.parent / name)

    def test_two_clones_of_one_origin_are_both_at_the_merged_main_after_one_sync(self):
        w = World(); am = self.sibling(w)
        tip = w.merged_on_origin({"src/worker.js": "new code\n"})
        out = pcs.sync_project_checkout(w.live, "main", run_git, env={}, siblings=[{"path": str(am)}])
        self.assertTrue(out["synced"]); self.assertEqual(out["to"], tip)
        self.assertEqual(len(out["checkouts"]), 1)
        self.assertEqual((out["checkouts"][0]["synced"], out["checkouts"][0]["to"]), (True, tip))
        self.assertEqual(git(["rev-parse", "HEAD"], am).strip(), tip)
        self.assertEqual((am / "src" / "worker.js").read_text(), "new code\n")

    def test_a_sibling_with_a_modified_tracked_file_is_left_and_named(self):
        w = World(); am = self.sibling(w); before = git(["rev-parse", "HEAD"], am).strip()
        (am / "a.txt").write_text("edit\n")
        w.merged_on_origin({"src/worker.js": "x\n"})
        out = pcs.sync_project_checkout(w.live, "main", run_git, env={}, siblings=[{"path": str(am)}])
        self.assertTrue(out["synced"])
        sib = out["checkouts"][0]
        self.assertEqual((sib["synced"], sib["reason_code"]), (False, "tracked-dirty"))
        self.assertEqual(git(["rev-parse", "HEAD"], am).strip(), before)
        self.assertEqual((am / "a.txt").read_text(), "edit\n")

    def test_a_sibling_on_another_branch_is_left_as_it_is(self):
        w = World(); am = self.sibling(w)
        git(["checkout", "-q", "-b", "agent/x"], am); before = git(["rev-parse", "HEAD"], am).strip()
        w.merged_on_origin({"src/worker.js": "x\n"})
        out = pcs.sync_project_checkout(w.live, "main", run_git, env={}, siblings=[{"path": str(am)}])
        sib = out["checkouts"][0]
        self.assertEqual((sib["synced"], sib["reason_code"]), (False, "other-branch"))
        self.assertEqual(git(["rev-parse", "HEAD"], am).strip(), before)

    def test_one_clone_with_no_siblings_behaves_as_before(self):
        w = World(); tip = w.merged_on_origin({"src/worker.js": "x\n"})
        out = pcs.sync_project_checkout(w.live, "main", run_git, env={}, siblings=[])
        self.assertEqual((out["synced"], out["to"]), (True, tip))
        self.assertNotIn("checkouts", out)

    def test_a_checkout_of_another_origin_is_not_a_sibling(self):
        w = World()
        other = Path(tempfile.mkdtemp(prefix="other-")) / "other"
        git(["init", "-q", "-b", "main", str(other)], other.parent)
        git(["remote", "add", "origin", "/nonexistent/elsewhere.git"], other)
        w.merged_on_origin({"src/worker.js": "x\n"})
        out = pcs.sync_project_checkout(w.live, "main", run_git, env={}, siblings=[{"path": str(other)}])
        self.assertEqual(out["checkouts"], [])


if __name__ == "__main__":
    unittest.main()
