"""Paste-validation tests for POST /api/settings/claude-token.

Run from the repository root:
    python -m pytest python/dashboard/tests/test_claude_settings_token.py

All side effects are patched: no real env file is written, no pipeline is
started or restarted, and no network calls are made.
"""
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

DASHBOARD_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(DASHBOARD_DIR))

import app  # noqa: E402

ENDPOINT = "/api/settings/claude-token"
SECRET_SUFFIX = "A" * 40
VALID_TOKEN = "sk-ant-oat01-" + SECRET_SUFFIX


class ClaudeTokenRouteTests(unittest.TestCase):
    def setUp(self):
        app.app.config["TESTING"] = True
        self.client = app.app.test_client()
        # Restore os.environ after each test so the success path's env mutation
        # never leaks a token into other tests.
        env_patch = patch.dict("os.environ", {}, clear=False)
        env_patch.start()
        self.addCleanup(env_patch.stop)
        self.write_env = self._start(patch("app.write_env_value"))
        self.pipeline_running = self._start(patch("app._pipeline_running", return_value=False))
        self.restart = self._start(patch("app._restart_pipeline"))

    def _start(self, p):
        mock = p.start()
        self.addCleanup(p.stop)
        return mock

    def _post(self, token):
        return self.client.post(ENDPOINT, json={"token": token})

    def test_internal_space_is_rejected_and_not_saved(self):
        resp = self._post("sk-ant-oat01-AAAA " + SECRET_SUFFIX)
        self.assertEqual(resp.status_code, 400)
        self.write_env.assert_not_called()

    def test_embedded_newline_is_rejected_and_not_saved(self):
        resp = self._post("sk-ant-oat01-AAAA\n" + SECRET_SUFFIX)
        self.assertEqual(resp.status_code, 400)
        self.write_env.assert_not_called()

    def test_surrounding_whitespace_is_stripped_and_saved(self):
        resp = self._post("  " + VALID_TOKEN + "  ")
        self.assertEqual(resp.status_code, 200)
        self.write_env.assert_called_once()
        args = self.write_env.call_args.args
        self.assertEqual(args[1:], ("CLAUDE_CODE_OAUTH_TOKEN", VALID_TOKEN))
        self.assertEqual(os.environ.get("CLAUDE_CODE_OAUTH_TOKEN"), VALID_TOKEN)

    def test_empty_token_is_rejected_with_required_description(self):
        resp = self._post("")
        self.assertEqual(resp.status_code, 400)
        self.assertIn(b"token is required", resp.data)
        self.write_env.assert_not_called()

    def test_whitespace_only_token_is_rejected_with_required_description(self):
        resp = self._post("   \n\t ")
        self.assertEqual(resp.status_code, 400)
        self.assertIn(b"token is required", resp.data)
        self.write_env.assert_not_called()

    def test_missing_oat_prefix_is_rejected_and_not_saved(self):
        resp = self._post("sk-ant-api03-" + SECRET_SUFFIX)
        self.assertEqual(resp.status_code, 400)
        self.write_env.assert_not_called()

    def test_no_response_body_leaks_token_value(self):
        submitted = [
            "sk-ant-oat01-AAAA " + SECRET_SUFFIX,
            "sk-ant-oat01-AAAA\n" + SECRET_SUFFIX,
            "sk-ant-api03-" + SECRET_SUFFIX,
            VALID_TOKEN,
        ]
        for token in submitted:
            with self.subTest(token=token[:12]):
                resp = self._post(token)
                body = resp.get_data(as_text=True)
                self.assertNotIn(SECRET_SUFFIX, body)
                self.assertNotIn(token.strip(), body)


if __name__ == "__main__":
    unittest.main()
