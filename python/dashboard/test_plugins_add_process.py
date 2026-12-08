"""Tests for POST /api/plugins/add accepting optional 'url' and 'process' fields.

Modeled on test_plugins_add_tab.py. Invalid url/process are rejected with 400 before
anything is written; absent url/process leave the entry with only the base keys.

Run: .venv/bin/python -m unittest python.dashboard.test_plugins_add_process -v
"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class PluginsAddProcessTest(unittest.TestCase):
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
        body.setdefault("name", "url-process-plugin")
        return self.client.post("/api/plugins/add", json=body)

    def test_valid_url_and_process_are_stored(self):
        url = "http://localhost:8080/x"
        process = {"command": "node server.js"}
        resp = self._post_add(url=url, process=process)
        self.assertEqual(resp.status_code, 200)
        entry = app._read_plugins_manifest()[0]
        self.assertEqual(entry["url"], url)
        self.assertEqual(entry["process"], process)

    def test_bad_url_is_rejected_and_nothing_written(self):
        for bad in ("ftp://x", "not a url"):
            resp = self._post_add(url=bad)
            self.assertEqual(resp.status_code, 400)
            self.assertIn(b"url:", resp.data)
        self.assertEqual(app._read_plugins_manifest(), [])

    def test_process_without_command_is_rejected_and_nothing_written(self):
        resp = self._post_add(process={"args": []})
        self.assertEqual(resp.status_code, 400)
        self.assertIn(b"process:", resp.data)
        self.assertEqual(app._read_plugins_manifest(), [])

    def test_add_without_url_or_process_has_exactly_the_base_keys(self):
        resp = self._post_add()
        self.assertEqual(resp.status_code, 200)
        entry = app._read_plugins_manifest()[0]
        self.assertEqual(set(entry.keys()), {"name", "registerPath", "enabled", "description"})


if __name__ == "__main__":
    unittest.main()
