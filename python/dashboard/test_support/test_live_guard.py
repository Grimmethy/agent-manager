"""Tests for the live-checkout guard (test_support.live_guard).

Verifies that the guard correctly refuses to run from a LIVE checkout and
allows running from a safe location (worktree or fresh clone).

Run: .venv/bin/python -m unittest python.dashboard.test_support.test_live_guard -v
"""
import os
import sys
import tempfile
import unittest
from io import StringIO
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

from live_guard import check_live_checkout  # noqa: E402


class LiveGuardTest(unittest.TestCase):
    """Test the live-checkout guard logic."""
    
    def test_guard_allows_when_allow_env_var_is_set(self):
        """When AGENT_MANAGER_ALLOW_LIVE_TESTS is set, the guard should allow running."""
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_ALLOW_LIVE_TESTS": "1"}):
            # Should not raise
            check_live_checkout()
    
    def test_guard_allows_when_no_env_file(self):
        """When agent-manager.env doesn't exist, the guard should allow running."""
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            # Create instances/ with heartbeat files but no env file
            instances = tmp / "pipeline" / "instances"
            instances.mkdir(parents=True)
            (instances / "worker-1.json").write_text('{"status": "working"}')
            
            # Patch the package_root check to point to our temp dir
            with mock.patch("live_guard.Path") as MockPath:
                # Mock Path class and its resolve method
                mock_path_instance = MockPath.return_value
                mock_path_instance.resolve.return_value.parent.parent.parent = tmp
                # Should not raise
                check_live_checkout()
    
    def test_guard_allows_when_no_pipeline(self):
        """When agent-manager.env exists but no pipeline is running, the guard should allow."""
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            # Create env file but no pipeline
            (tmp / "agent-manager.env").write_text("AGENT_MANAGER_PIPELINE_DIR=/tmp/pipeline\n")
            
            # Patch the package_root check to point to our temp dir
            with mock.patch("live_guard.Path") as MockPath:
                mock_path_instance = MockPath.return_value
                mock_path_instance.resolve.return_value.parent.parent.parent = tmp
                # Should not raise
                check_live_checkout()
    
    def test_guard_refuses_when_live_conditions_detected(self):
        """When both agent-manager.env and heartbeat files exist, the guard should refuse."""
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            # Create both env file and pipeline
            (tmp / "agent-manager.env").write_text("AGENT_MANAGER_PIPELINE_DIR=/tmp/pipeline\n")
            instances = tmp / "pipeline" / "instances"
            instances.mkdir(parents=True)
            (instances / "worker-1.json").write_text('{"status": "working"}')
            
            # Patch the package_root check and ensure no allow env var
            with mock.patch.dict(os.environ, {}, clear=True):
                with mock.patch("live_guard.Path") as MockPath:
                    mock_path_instance = MockPath.return_value
                    mock_path_instance.resolve.return_value.parent.parent.parent = tmp
                    with self.assertRaises(SystemExit) as ctx:
                        check_live_checkout()
                    self.assertEqual(ctx.exception.code, 1)
    
    def test_guard_message_includes_helpful_info(self):
        """The error message should include helpful information about how to fix it."""
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            # Create both env file and pipeline
            (tmp / "agent-manager.env").write_text("AGENT_MANAGER_PIPELINE_DIR=/tmp/pipeline\n")
            instances = tmp / "pipeline" / "instances"
            instances.mkdir(parents=True)
            (instances / "worker-1.json").write_text('{"status": "working"}')
            
            # Capture stderr to verify the message
            captured_stderr = StringIO()
            
            with mock.patch.dict(os.environ, {}, clear=True):
                with mock.patch("live_guard.Path") as MockPath:
                    mock_path_instance = MockPath.return_value
                    mock_path_instance.resolve.return_value.parent.parent.parent = tmp
                    with mock.patch("sys.stderr", captured_stderr):
                        with self.assertRaises(SystemExit) as ctx:
                            check_live_checkout()
                        
                        self.assertEqual(ctx.exception.code, 1)
            
            # Verify the message includes helpful info
            stderr_output = captured_stderr.getvalue()
            self.assertIn("REFUSED", stderr_output)
            self.assertIn("worktree", stderr_output.lower())
            self.assertIn("AGENT_MANAGER_ALLOW_LIVE_TESTS", stderr_output)


if __name__ == "__main__":
    unittest.main()
