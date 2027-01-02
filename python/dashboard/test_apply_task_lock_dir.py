"""apply-task.sh must honour AGENT_MANAGER_LOCK_DIR, the same variable the Python apply lock reads.

Runs the real scripts/apply-task.sh against temp directories only: HOME, the repo root and the
pipeline dir are all temp paths, so nothing touches live state.
"""
import fcntl
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "apply-task.sh"
LOCK_NAME = "apply-task.lock"


class ApplyTaskLockDirTest(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp()
        self.repo = tempfile.mkdtemp()
        self.pipeline = tempfile.mkdtemp()
        self.override = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self.addCleanup(shutil.rmtree, self.repo, True)
        self.addCleanup(shutil.rmtree, self.pipeline, True)
        self.addCleanup(shutil.rmtree, self.override, True)

    def _env(self, lock_dir):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("AGENT_MANAGER_")}
        env["HOME"] = self.home
        env["AGENT_MANAGER_REPO_ROOT"] = self.repo
        env["AGENT_MANAGER_PIPELINE_DIR"] = self.pipeline
        if lock_dir is not None:
            env["AGENT_MANAGER_LOCK_DIR"] = lock_dir
        return env

    def _run(self, lock_dir):
        return subprocess.run(
            ["bash", str(SCRIPT)],
            env=self._env(lock_dir),
            capture_output=True,
            text=True,
            timeout=120,
        )

    def test_lock_lands_in_override_dir_not_home(self):
        self._run(self.override)
        self.assertTrue(os.path.exists(os.path.join(self.override, LOCK_NAME)))
        default_dir = os.path.join(self.home, ".local", "state", "agent-manager", "locks")
        self.assertFalse(os.path.exists(os.path.join(default_dir, LOCK_NAME)))

    def test_held_override_lock_makes_second_run_skip(self):
        fd = os.open(os.path.join(self.override, LOCK_NAME), os.O_CREAT | os.O_RDWR)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = self._run(self.override)
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertIn("apply skipped", result.stdout)
        self.assertIn("nothing applied this tick", result.stdout)

    def test_unset_override_uses_home_default(self):
        self._run(None)
        default_dir = os.path.join(self.home, ".local", "state", "agent-manager", "locks")
        self.assertTrue(os.path.exists(os.path.join(default_dir, LOCK_NAME)))

    def test_empty_override_falls_back_to_home_default(self):
        # An empty AGENT_MANAGER_LOCK_DIR must behave like an unset one (':-' expansion),
        # not resolve to a relative or root-level lock path.
        self._run("")
        default_dir = os.path.join(self.home, ".local", "state", "agent-manager", "locks")
        self.assertTrue(os.path.exists(os.path.join(default_dir, LOCK_NAME)))

    def test_override_with_spaces_is_honoured(self):
        spaced = os.path.join(self.override, "dir with spaces")
        os.mkdir(spaced)
        self._run(spaced)
        self.assertTrue(os.path.exists(os.path.join(spaced, LOCK_NAME)))

    def test_free_lock_with_nothing_approved_exits_zero(self):
        # Free lock, no approved tasks: the pass runs and reports nothing to do, so exit 0.
        result = self._run(self.override)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("apply skipped", result.stdout)


if __name__ == "__main__":
    unittest.main()
