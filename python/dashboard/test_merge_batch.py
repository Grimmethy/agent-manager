"""POST /api/git/branches/merge-batch on real git repositories in a temporary folder. No network, no live queue.

Run: .venv/bin/python -m unittest python.dashboard.test_merge_batch -v
"""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
import main_push_rules  # noqa: E402
from routes import merge_batch, pipeline_1_more as single  # noqa: E402

A, B, C = "agent/adhoc-one-1790000000001", "agent/adhoc-two-1790000000002", "agent/adhoc-three-1790000000003"


def git(cwd, *args):
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class MergeBatchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(mock.patch.stopall)
        self.origin, self.repo, self.q = Path(tmp.name) / "origin.git", Path(tmp.name) / "repo", Path(tmp.name) / "queue"
        self.q.mkdir()
        git(tmp.name, "init", "-q", "--bare", "-b", "main", str(self.origin))
        git(tmp.name, "clone", "-q", str(self.origin), str(self.repo))
        git(self.repo, "config", "user.name", "t")
        git(self.repo, "config", "user.email", "t@example.invalid")
        git(self.repo, "checkout", "-q", "-b", "main")
        self.commit("base.txt", "base\n")
        git(self.repo, "push", "-q", "origin", "main")
        self.sha = {A: self.branch(A, "a.txt", "a\n"), B: self.branch(B, "b.txt", "b\n"), C: self.branch(C, "a.txt", "clash\n")}
        self.base = self.head("main")
        self.pushes = Path(tmp.name) / "pushes"
        hook = self.origin / "hooks" / "post-receive"
        hook.write_text(f"#!/bin/sh\nwhile read o n r; do echo \"$r\" >> '{self.pushes}'; done\n")
        hook.chmod(0o755)
        self.refused, self.not_ready, self.after = {}, set(), []
        real_ready = main_push_rules.MainPushNotReady

        def validate(root, branch, force, scope=None):
            self.assertIs(force, False)
            if branch in self.refused:
                raise self.refused[branch]
            return {"match": {"branch": branch, "title": branch[-13:], "mainBranch": "main"}, "main_branch": "main", "repo_root": root, "scope": scope}

        def ready(qdir, branch, sha, **kw):
            self.assertEqual((qdir, sha), (self.q, self.sha_sent[branch]))
            if branch in self.not_ready:
                raise real_ready("main write refused: no READY record")
        self.lock = mock.patch.object(app, "_acquire_apply_lock", return_value=7).start()
        self.unlock = mock.patch.object(app, "_release_apply_lock").start()
        for obj, name, kw in ((app, "get_active_repo_root", {"return_value": str(self.repo)}), (app, "queue_dir", {"return_value": self.q}),
                              (app, "PACKAGE_ROOT", {"new": self.repo}), (single, "_validate_and_authorize_merge", {"side_effect": validate}),
                              (main_push_rules, "assert_main_push_ready", {"side_effect": ready}),
                              (single, "_record_merge_in_task_file", {"side_effect": lambda b, m, q=None: self.after.append(("stamp", b))}),
                              (single, "_record_merge_in_task_log", {"side_effect": lambda r, b, m, q=None: self.after.append(("log", b))}),
                              (single, "_apply_post_merge_side_effects", {"side_effect": lambda c: self.after.append(("scan", c["match"]["branch"])) or {"synced": True}})):
            mock.patch.object(obj, name, **kw).start()
        self.client = app.app.test_client()

    def commit(self, name, text):
        (self.repo / name).write_text(text)
        git(self.repo, "add", name)
        git(self.repo, "commit", "-qm", name)

    def branch(self, name, path, text):
        git(self.repo, "checkout", "-q", "-b", name, "main")
        self.commit(path, text)
        git(self.repo, "push", "-q", "origin", name)
        sha = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", "-q", "main")
        return sha

    def head(self, ref):
        return git(self.origin, "rev-parse", ref)

    def post(self, *branches, **sha):
        self.sha_sent = {b: sha.get("sha") or self.sha[b] for b in branches}
        return self.client.post("/api/git/branches/merge-batch", json={"branches": [{"branch": b, "sha": self.sha_sent[b]} for b in branches]})

    def assert_nothing_changed(self, resp, branch):
        self.assertEqual((resp.status_code, resp.get_json()["branch"]), (409, branch), resp.get_json())
        self.assertEqual(self.head("main"), self.base)
        self.assertFalse(self.pushes.exists(), "no push reached the remote")
        self.assertEqual(self.after, [])
        self.assertEqual(git(self.repo, "worktree", "list").count("\n"), 0, "the temporary worktree is gone")
        self.assertEqual(self.lock.call_count, self.unlock.call_count)

    def test_two_branches_land_with_one_push_and_two_merge_commits_in_order(self):
        before = (git(self.repo, "rev-parse", "HEAD"), git(self.repo, "status", "--porcelain"))
        resp = self.post(A, B)
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertEqual(self.pushes.read_text().split().count("refs/heads/main"), 1)
        self.assertEqual(git(self.origin, "log", "--first-parent", "--reverse", "--format=%P", f"{self.base}..main").splitlines()[0].split(), [self.base, self.sha[A]])
        self.assertEqual(git(self.origin, "rev-parse", "main^2"), self.sha[B])
        self.assertEqual(git(self.origin, "rev-list", "--merges", "--count", "main"), "2")
        self.assertEqual(self.after, [("scan", B), ("stamp", A), ("log", A), ("stamp", B), ("log", B)])
        self.assertEqual(git(self.origin, "branch", "--list", "agent/*").split(), [C], "merged branches are removed, the other stays")
        self.assertEqual((git(self.repo, "rev-parse", "HEAD"), git(self.repo, "status", "--porcelain")), before, "the checkout itself is not touched")
        self.assertEqual(self.unlock.call_count, 1)

    def test_a_wrong_sha_changes_nothing(self):
        resp = self.post(A, B, sha="0" * 40)
        self.assert_nothing_changed(resp, A)
        self.assertEqual(resp.get_json()["code"], "head_moved")

    def test_a_branch_pushed_after_the_last_fetch_changes_nothing(self):
        other = self.repo.parent / "other"
        git(self.repo.parent, "clone", "-q", "-b", B, str(self.origin), str(other))
        (other / "late.txt").write_text("late\n")
        git(other, "add", "late.txt")
        git(other, "commit", "-qm", "late")
        self.pushes.unlink(missing_ok=True)
        git(other, "push", "-q", "origin", B)
        self.pushes.unlink()
        self.assert_nothing_changed(self.post(A, B), B)

    def test_a_branch_the_single_route_refuses_changes_nothing(self):
        for error in (PermissionError("its hub is not finished"), LookupError("not listed")):
            self.refused = {B: error}
            resp = self.post(A, B)
            self.assert_nothing_changed(resp, B)
            self.assertEqual(resp.get_json()["reason"], str(error.args[0]))

    def test_a_branch_without_a_ready_record_changes_nothing(self):
        self.not_ready = {B}
        self.assert_nothing_changed(self.post(A, B), B)

    def test_a_conflict_changes_nothing_and_names_the_branch(self):
        resp = self.post(A, C)
        self.assert_nothing_changed(resp, C)
        self.assertEqual(resp.get_json()["code"], "conflict")

    def test_a_refused_push_changes_nothing_and_releases_the_lock(self):
        hook = self.origin / "hooks" / "pre-receive"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o755)
        self.assertEqual(self.post(A, B).status_code, 500)
        self.assertEqual((self.head("main"), self.after, self.unlock.call_count), (self.base, [], 1))

    def test_a_busy_lock_is_a_409_and_changes_nothing(self):
        self.lock.side_effect = RuntimeError("held")
        self.assertEqual(self.post(A).status_code, 409)
        self.assertEqual(self.head("main"), self.base)

    def test_a_failed_after_merge_step_is_a_warning(self):
        with mock.patch.object(single, "_record_merge_in_task_file", side_effect=OSError("disk full")):
            resp = self.post(A)
        self.assertEqual(resp.status_code, 200)
        self.assertIn("disk full", resp.get_json()["warnings"][0])

    def test_a_batch_names_the_plugins_that_need_a_restart_once(self):
        fake = mock.Mock(return_value=(["p1"], 0.0, 1))
        with mock.patch.object(single, "_plugins_behind_after_merge", fake):
            resp = self.post(A, B)
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertEqual(resp.get_json()["restartNeeded"], ["p1"])
        self.assertEqual(fake.call_count, 1)

    def test_a_refused_batch_does_not_check_the_plugins(self):
        fake = mock.Mock(return_value=([], 0.0, 0))
        self.refused = {B: PermissionError("its hub is not finished")}
        with mock.patch.object(single, "_plugins_behind_after_merge", fake):
            self.assert_nothing_changed(self.post(A, B), B)
        fake.assert_not_called()

    def test_a_bad_list_is_a_400(self):
        full = {"branch": A, "sha": "a" * 40}
        for branches in ([], None, "x", [{}], [{"branch": A}], [{"branch": A, "sha": "abc"}], [full, full]):
            self.assertEqual(self.client.post("/api/git/branches/merge-batch", json={"branches": branches}).status_code, 400, branches)
        self.lock.assert_not_called()


if __name__ == "__main__":
    unittest.main()
