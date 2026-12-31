"""Tests for POST /api/plugins/add accepting an optional 'tab' declaration (Docs/
hub-tasks-extraction-plan.md section 5, piece 1: manifest schema + GET /api/plugins).

A register.js-only plugin (no server slot) declares its dashboard tab this way. An
invalid tab is rejected with 400 before anything is written; GET /api/plugins then
returns it as part of the raw manifest entry, same as any other field.

Run: .venv/bin/python -m unittest python.dashboard.test_plugins_add_tab -v
"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class PluginsAddTabTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        d = Path(self._tmp.name)
        self._orig_manifest = app.PLUGINS_MANIFEST_PATH
        app.PLUGINS_MANIFEST_PATH = d / "plugins.json"
        app._write_plugins_manifest([])

        # api_plugins_add requires registerPath to be an existing .js file.
        self._register_js = d / "register.js"
        self._register_js.write_text("module.exports = {};\n", encoding="utf-8")

        self.client = app.app.test_client()

    def tearDown(self):
        app.PLUGINS_MANIFEST_PATH = self._orig_manifest
        self._tmp.cleanup()

    def _post_add(self, **body):
        body.setdefault("registerPath", str(self._register_js))
        body.setdefault("name", "hub-tasks-plugin")
        return self.client.post("/api/plugins/add", json=body)

    def test_add_without_tab_is_unaffected(self):
        resp = self._post_add()
        self.assertEqual(resp.status_code, 200)
        self.assertNotIn("tab", resp.get_json()["plugin"])

    def test_add_with_valid_tab_is_stored_and_returned(self):
        tab = {"key": "hub-tasks", "label": "Hub Tasks", "kind": "script", "script": "ui/hub-tasks.js"}
        resp = self._post_add(tab=tab)
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["plugin"]["tab"], tab)

        manifest = app._read_plugins_manifest()
        self.assertEqual(manifest[0]["tab"], tab)

        # GET /api/plugins is a raw passthrough of the manifest -- the tab rides along.
        get_resp = self.client.get("/api/plugins")
        self.assertEqual(get_resp.get_json()["plugins"][0]["tab"], tab)

    def test_add_with_invalid_tab_is_rejected_and_nothing_written(self):
        resp = self._post_add(tab={"key": "hub-tasks"})  # missing label/kind/script
        self.assertEqual(resp.status_code, 400)
        self.assertIn(b"tab:", resp.data)
        self.assertEqual(app._read_plugins_manifest(), [])

    def test_add_with_valid_url_and_process_is_stored(self):
        url = "https://localhost:3456"
        process = {
            "command": "node",
            "args": ["server.js"],
            "cwd": "/opt/plugins/promptforge",
            "env": {"PORT": "3456"},
            "healthPath": "/healthz",
        }
        resp = self._post_add(url=url, process=process)
        self.assertEqual(resp.status_code, 200)
        plugin = resp.get_json()["plugin"]
        self.assertEqual(plugin["url"], url)
        # The response names the env variables and never echoes their values; the stored manifest keeps them.
        expected = {k: v for k, v in process.items() if k != "env"}
        self.assertEqual(plugin["process"], {**expected, "envNames": ["PORT"]})

        manifest = app._read_plugins_manifest()
        self.assertEqual(manifest[0]["url"], url)
        self.assertEqual(manifest[0]["process"], process)

    def test_add_with_bad_url_is_rejected_with_400(self):
        # Non http(s) URL
        resp = self._post_add(url="ftp://localhost:3456")
        self.assertEqual(resp.status_code, 400)
        self.assertIn(b"url:", resp.data)
        self.assertEqual(app._read_plugins_manifest(), [])

        # Empty string
        resp = self._post_add(url="")
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(app._read_plugins_manifest(), [])

        # Missing scheme
        resp = self._post_add(url="localhost:3456")
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(app._read_plugins_manifest(), [])

    def test_add_with_process_without_command_is_rejected_with_400(self):
        # Process block present but no command
        resp = self._post_add(process={"args": ["server.js"]})
        self.assertEqual(resp.status_code, 400)
        self.assertIn(b"process:", resp.data)
        self.assertIn(b"command", resp.data)
        self.assertEqual(app._read_plugins_manifest(), [])

        # Command is empty
        resp = self._post_add(process={"command": ""})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(app._read_plugins_manifest(), [])

    def test_add_with_invalid_process_keys_is_rejected(self):
        # Unknown key in process
        resp = self._post_add(process={"command": "node", "bogus": True})
        self.assertEqual(resp.status_code, 400)
        self.assertIn(b"unknown key", resp.data)
        self.assertEqual(app._read_plugins_manifest(), [])

        # args not a list of strings
        resp = self._post_add(process={"command": "node", "args": "not-a-list"})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(app._read_plugins_manifest(), [])

        # healthPath not starting with /
        resp = self._post_add(process={"command": "node", "healthPath": "no-slash"})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(app._read_plugins_manifest(), [])

    def test_add_without_url_or_process_behaves_as_today(self):
        # Existing behaviour: no url/process stored, no validation triggered
        resp = self._post_add()
        self.assertEqual(resp.status_code, 200)
        plugin = resp.get_json()["plugin"]
        self.assertNotIn("url", plugin)
        self.assertNotIn("process", plugin)


if __name__ == "__main__":
    unittest.main()
