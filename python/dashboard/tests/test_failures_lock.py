"""Regression: the failures lock must create a missing state directory instead of raising FileNotFoundError."""
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
DASHBOARD = os.path.dirname(HERE)
sys.path.insert(0, DASHBOARD)

from flask import Flask  # noqa: E402
from routes import failures as failures_mod  # noqa: E402


class AcquireLockMissingDirTest(unittest.TestCase):
    def test_acquire_lock_creates_missing_parent_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = os.path.join(tmp, "missing-dir")
            lock_file = os.path.join(state_dir, "failures-cache.lock")
            with mock.patch.object(failures_mod, "_CACHE_DIR", state_dir), \
                    mock.patch.object(failures_mod, "_LOCK_FILE", lock_file):
                acquired = failures_mod._acquire_lock()
            self.assertTrue(acquired)
            self.assertTrue(os.path.isfile(lock_file))

    def test_acquire_lock_succeeds_when_state_dir_already_exists(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = os.path.join(tmp, "existing-dir")
            os.makedirs(state_dir)
            lock_file = os.path.join(state_dir, "failures-cache.lock")
            acquired = failures_mod._acquire_lock(lock_file)
            self.assertTrue(acquired)
            self.assertTrue(os.path.isfile(lock_file))


class FailuresRouteMissingDirTest(unittest.TestCase):
    def setUp(self):
        app = Flask("failures-lock-test", template_folder=os.path.join(DASHBOARD, "templates"))
        app.register_blueprint(failures_mod.failures_bp)
        app.config["TESTING"] = True
        self.client = app.test_client()

    def test_get_failures_with_missing_state_dir_is_not_500(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = os.path.join(tmp, "missing-dir")
            lock_file = os.path.join(state_dir, "failures-cache.lock")
            with mock.patch.object(failures_mod, "_CACHE_DIR", state_dir), \
                    mock.patch.object(failures_mod, "_CACHE_FILE", os.path.join(state_dir, "failures-cache.json")), \
                    mock.patch.object(failures_mod, "_LOCK_FILE", lock_file), \
                    mock.patch.object(failures_mod, "Popen") as popen:
                resp = self.client.get("/failures")
            self.assertNotEqual(resp.status_code, 500)
            self.assertEqual(resp.status_code, 200)
            self.assertTrue(os.path.isfile(lock_file))
            popen.assert_called_once()


if __name__ == "__main__":
    unittest.main()
