"""_detect_main_branch must follow origin/HEAD before the main-then-master guess (a stray unrelated `main` must not win)."""
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))
import app_branch_helpers as h


def _git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)


def _origin_with_stray_main(tmp):
    bare, seed, clone = (os.path.join(tmp, n) for n in ("bare", "seed", "clone"))
    _git(tmp, "init", "--bare", "-b", "master", bare)
    _git(tmp, "init", "-b", "master", seed)
    for k, v in (("user.email", "t@example.com"), ("user.name", "T")):
        _git(seed, "config", k, v)
    open(os.path.join(seed, "a.txt"), "w").write("a\n")
    _git(seed, "add", "a.txt"); _git(seed, "commit", "-m", "real"); _git(seed, "push", bare, "master")
    _git(seed, "checkout", "--orphan", "main"); _git(seed, "rm", "-q", "-f", "a.txt")
    open(os.path.join(seed, "b.txt"), "w").write("b\n")
    _git(seed, "add", "b.txt"); _git(seed, "commit", "-m", "stray"); _git(seed, "push", bare, "main")
    _git(tmp, "clone", "-q", bare, clone)
    return clone


class DetectMainBranchTest(unittest.TestCase):
    def setUp(self):
        self._env = mock.patch.dict(os.environ, {}, clear=False)
        self._env.start()
        os.environ.pop("AGENT_MANAGER_MAIN_BRANCH", None)

    def tearDown(self):
        self._env.stop()

    def test_origin_head_master_beats_stray_main(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(h._detect_main_branch(_origin_with_stray_main(tmp)), "master")

    def test_unset_origin_head_falls_back_to_main_first(self):
        with tempfile.TemporaryDirectory() as tmp:
            clone = _origin_with_stray_main(tmp)
            _git(clone, "remote", "set-head", "origin", "-d")
            self.assertEqual(h._detect_main_branch(clone), "main")

    def test_override_wins(self):
        with tempfile.TemporaryDirectory() as tmp:
            clone = _origin_with_stray_main(tmp)
            os.environ["AGENT_MANAGER_MAIN_BRANCH"] = "main"
            self.assertEqual(h._detect_main_branch(clone), "main")


if __name__ == "__main__":
    unittest.main()
