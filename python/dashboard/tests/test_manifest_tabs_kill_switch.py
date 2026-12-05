"""Tests for the AGENT_MANAGER_MANIFEST_TABS kill switch.

unittest.TestCase classes (the package's convention):
    python -I -m pytest python/dashboard/tests/test_manifest_tabs_kill_switch.py
"""
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

# `python -I` ignores PYTHONPATH, so put dashboard/ on sys.path explicitly.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import app  # noqa: E402


class ManifestTabsKillSwitchTests(unittest.TestCase):
    def setUp(self):
        self.client = app.app.test_client()

    def test_flag_false_disables_helper(self):
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_MANIFEST_TABS": "false"}):
            self.assertFalse(app._manifest_tabs_enabled())

    def test_flag_false_makes_api_plugins_report_disabled(self):
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_MANIFEST_TABS": "false"}):
            resp = self.client.get("/api/plugins")
            self.assertEqual(resp.status_code, 200)
            body = resp.get_json()
            self.assertIs(body["manifestTabsEnabled"], False)
            self.assertIn("plugins", body)

    def test_flag_false_asset_route_returns_404(self):
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_MANIFEST_TABS": "false"}):
            path, err, status = app._resolve_plugin_ui_asset("any-plugin", "tab.js")
            self.assertIsNone(path)
            self.assertEqual(status, 404)
            self.assertIn("disabled", err)


if __name__ == "__main__":
    unittest.main()
