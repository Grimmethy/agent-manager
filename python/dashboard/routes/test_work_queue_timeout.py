"""Unit test: the work-queue node runner has no fixed subprocess timeout, and it runs the data script with the right argv, stdin, env and keywords. subprocess.run is patched; no node process runs."""
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import work_queue  # noqa: E402

REGISTRY_VAR = "AGENT_MANAGER_PROJECTS_REGISTRY_PATH"
EXPECTED_KEYWORDS = {"input", "capture_output", "text", "env"}


class WorkQueueRunnerNoTimeoutTests(unittest.TestCase):
    def test_run_node_passes_no_timeout(self):
        with mock.patch.dict(os.environ, {REGISTRY_VAR: "/nonexistent/registry.json"}):
            with mock.patch.object(work_queue.subprocess, "run") as run:
                work_queue._run_node("{}")
        self.assertEqual(run.call_count, 1)
        self.assertNotIn("timeout", run.call_args.kwargs)

    def test_run_node_passes_exactly_the_expected_keywords(self):
        with mock.patch.dict(os.environ, {REGISTRY_VAR: "/nonexistent/registry.json"}):
            with mock.patch.object(work_queue.subprocess, "run") as run:
                work_queue._run_node("{}")
        self.assertEqual(run.call_count, 1)
        self.assertEqual(set(run.call_args.kwargs), EXPECTED_KEYWORDS)

    def test_run_node_runs_the_data_script_with_the_stdin_text(self):
        with mock.patch.dict(os.environ, {REGISTRY_VAR: "/nonexistent/registry.json"}):
            with mock.patch.object(work_queue.subprocess, "run") as run:
                work_queue._run_node("{}")
        self.assertEqual(run.call_args.args[0], ["node", str(work_queue.DATA_JS)])
        self.assertEqual(run.call_args.kwargs["input"], "{}")

    def test_run_node_honours_the_script_argument(self):
        with mock.patch.dict(os.environ, {REGISTRY_VAR: "/nonexistent/registry.json"}):
            with mock.patch.object(work_queue.subprocess, "run") as run:
                work_queue._run_node("{}", script="/nonexistent/x.js")
        self.assertEqual(run.call_args.args[0][1], "/nonexistent/x.js")

    def test_run_node_sets_the_registry_path_in_env_when_unset(self):
        fake_app = types.ModuleType("app")
        fake_app.PROJECT_REGISTRY_PATH = "/nonexistent/registry.json"
        with mock.patch.dict(os.environ, {}):
            os.environ.pop(REGISTRY_VAR, None)
            with mock.patch.dict(sys.modules, {"app": fake_app}):
                with mock.patch.object(work_queue.subprocess, "run") as run:
                    work_queue._run_node("{}")
        self.assertEqual(run.call_args.kwargs["env"][REGISTRY_VAR], "/nonexistent/registry.json")


if __name__ == "__main__":
    unittest.main()
