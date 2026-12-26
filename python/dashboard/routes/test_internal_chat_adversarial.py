"""Adversarial-input tests for the internal chat routes (AC-29).

Run: python -m unittest python.dashboard.routes.test_internal_chat_adversarial -v
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

import app  # noqa: E402

TOKEN = "test-internal-token"
HEADERS = {"X-Internal-Token": TOKEN}


class TestInternalChatAdversarial(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        patch.dict(os.environ, {"AGENT_MANAGER_INTERNAL_TOKEN": TOKEN}).start()
        self.record_mock = patch.object(app, "record_project_registry_entry", return_value=True).start()
        patch.object(app, "_chat_roots", return_value=[]).start()
        app.app.config["TESTING"] = True
        self.client = app.app.test_client()

    def tearDown(self):
        patch.stopall()
        self.tmp.cleanup()

    def _register(self, body):
        return self.client.post("/api/internal/chat/register-repo", json=body, headers=HEADERS)

    def _run(self, body):
        return self.client.post("/api/internal/chat/run-command", json=body, headers=HEADERS)

    def test_register_non_string_path_is_400(self):
        for bad in (5, ["x"], {"a": 1}, True):
            with self.subTest(bad=bad):
                resp = self._register({"path": bad})
                self.assertEqual(resp.status_code, 400)
        self.record_mock.assert_not_called()

    def test_register_missing_directory_is_400_and_writes_nothing(self):
        missing = self.root / "no-such-repo"
        resp = self._register({"path": str(missing)})
        self.assertEqual(resp.status_code, 400)
        self.assertFalse(Path(str(missing) + "-pipeline").exists())
        self.assertEqual(list(self.root.iterdir()), [])
        self.record_mock.assert_not_called()

    def test_register_nul_byte_is_400_and_writes_nothing(self):
        resp = self._register({"path": str(self.root / "repo\x00evil")})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(list(self.root.iterdir()), [])
        self.record_mock.assert_not_called()

    def test_run_command_non_object_body_is_400(self):
        resp = self.client.post("/api/internal/chat/run-command", data="[1, 2]",
                                content_type="application/json", headers=HEADERS)
        self.assertEqual(resp.status_code, 400)

    def test_run_command_argv_not_list_of_strings_is_400(self):
        for bad in ("ls -la", [1, 2], [["ls"]], None):
            with self.subTest(bad=bad):
                resp = self._run({"argv": bad, "repo": "x", "proposalId": "p", "confirmedAt": "t"})
                self.assertEqual(resp.status_code, 400)

    def test_internal_chat_adversarial(self):
        # Non-allowlisted binary and shell metacharacters must be refused by chat_command_runner
        # (HTTP 200, ok false, refused reason) and must not execute anything.
        with patch.object(app, "get_pipeline_dir", return_value=self.root):
            for argv in (["definitely-not-allowlisted-xyz", "--flag"],
                         ["echo", "hi;", "&&", "$(touch pwned)"]):
                with self.subTest(argv=argv):
                    resp = self._run({"argv": argv, "repo": str(self.root), "proposalId": "p1",
                                      "confirmedAt": "2026-01-01T00:00:00Z"})
                    self.assertEqual(resp.status_code, 200)
                    body = resp.get_json()
                    self.assertIs(body.get("ok"), False)
                    self.assertIn("refused", body)
        self.assertFalse((self.root / "pwned").exists())


if __name__ == "__main__":
    unittest.main()
