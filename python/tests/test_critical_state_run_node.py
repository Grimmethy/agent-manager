"""The critical-state route runner waits for node with no fixed time limit.

The route runs `node src/critical-state.js` through subprocess.run. It must pass no
`timeout` (the old 15 s cutoff) and must pass an env copy of os.environ. subprocess.run
is mocked here, so no node process starts.
"""
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
DASHBOARD = os.path.normpath(os.path.join(HERE, "..", "dashboard"))
if DASHBOARD not in sys.path:
    sys.path.insert(0, DASHBOARD)

# flask is not needed to exercise the runner; stub it so the route module imports.
sys.modules.setdefault("flask", mock.MagicMock())
from routes import critical_state as cs  # noqa: E402


class RunNodeTests(unittest.TestCase):
    def _run_with_mock(self, *args):
        fake = mock.MagicMock(stdout="{}\n", stderr="", returncode=0)
        with mock.patch.object(cs.subprocess, "run", return_value=fake) as run:
            cs._run_node(*args)
        self.assertEqual(run.call_count, 1)
        return run.call_args

    def test_no_timeout_kwarg_is_passed(self):
        call = self._run_with_mock("status")
        self.assertNotIn("timeout", call.kwargs)

    def test_env_is_a_copy_of_os_environ(self):
        call = self._run_with_mock("status")
        self.assertIn("env", call.kwargs)
        self.assertEqual(call.kwargs["env"], dict(os.environ))
        self.assertIsNot(call.kwargs["env"], os.environ)

    def test_argv_runs_node_on_the_critical_script(self):
        call = self._run_with_mock("set-task", "HUB0001")
        argv = call.args[0]
        self.assertEqual(argv[0], "node")
        self.assertEqual(argv[1], str(cs.CRITICAL_JS))
        self.assertEqual(argv[2:], ["set-task", "HUB0001"])


if __name__ == "__main__":
    unittest.main()
