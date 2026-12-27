"""Unit test: the work-queue node runner has no fixed subprocess timeout. subprocess.run is patched; no node process runs."""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import work_queue  # noqa: E402


class WorkQueueRunnerNoTimeoutTests(unittest.TestCase):
    def test_run_node_passes_no_timeout(self):
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_PROJECTS_REGISTRY_PATH": "/nonexistent/registry.json"}):
            with mock.patch.object(work_queue.subprocess, "run") as run:
                work_queue._run_node("{}")
        self.assertEqual(run.call_count, 1)
        self.assertNotIn("timeout", run.call_args.kwargs)


if __name__ == "__main__":
    unittest.main()
