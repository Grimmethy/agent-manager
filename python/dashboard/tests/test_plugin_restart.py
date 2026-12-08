"""Tests for the plugin restart route and behindBy count.

unittest.TestCase classes (the package's convention); pytest collects them too:
    python -I -m pytest python/dashboard/tests/test_plugin_restart.py
"""
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from flask import Flask  # noqa: E402

from routes.plugins import plugins_bp  # noqa: E402

import plugin_process_manager as ppm  # noqa: E402


def _make_fake_app(tmpdir: Path):
    """Build a stand-in app module with the helpers the plugins routes need."""
    manifest_path = tmpdir / "plugins.json"
    manifest_path.write_text("[]", encoding="utf-8")

    fake_app = types.ModuleType("app")
    fake_app.PLUGINS_MANIFEST_PATH = manifest_path
    fake_app._read_plugins_manifest = lambda: json.loads(manifest_path.read_text(encoding="utf-8"))
    fake_app._write_plugins_manifest = lambda m: manifest_path.write_text(
        json.dumps(m, indent=2), encoding="utf-8"
    )
    fake_app._manifest_tabs_enabled = lambda: False
    fake_app._wait_for_plugin_health = lambda entry: True
    fake_app.ENV_FILE_PATH = None
    fake_app.read_env_file = lambda _: {}
    fake_app._pipeline_running = lambda: False
    fake_app._restart_pipeline = lambda: None
    fake_app._plugin_name_from_path = lambda p: Path(p).stem
    fake_app._validate_plugin_tab = lambda t: None
    fake_app._installed_plugin_version = lambda m, pid: None
    fake_app._plugins_install_dir = lambda: tmpdir / "plugins"
    fake_app._read_plugin_catalog = lambda: ({}, None)
    fake_app._version_tuple = lambda v: tuple(int(x) for x in v.split("."))
    fake_app._run_plugin_subprocess = lambda cmd, cwd: None
    return fake_app


class PluginRestartRouteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.tmpdir = Path(self.tmp.name)
        self.fake_app = _make_fake_app(self.tmpdir)
        self._patch = mock.patch.dict(sys.modules, {"app": self.fake_app})
        self._patch.start()
        self.flask_app = Flask(__name__)
        self.flask_app.register_blueprint(plugins_bp)
        self.client = self.flask_app.test_client()

    def tearDown(self):
        self._patch.stop()
        self.tmp.cleanup()

    def _seed_manifest(self, entries):
        self.fake_app._write_plugins_manifest(entries)

    def test_restart_unknown_name_returns_404(self):
        """POST /api/plugins/<unknown>/restart must 404 when no manifest entry matches."""
        self._seed_manifest([])
        resp = self.client.post("/api/plugins/ghost-plugin/restart", json={})
        self.assertEqual(resp.status_code, 404)

    def test_restart_entry_without_slot_or_processname_returns_400(self):
        """An entry that has neither slot nor processName is un-restartable: 400."""
        bare = [{"name": "lonely", "registerPath": "/tmp/x/register.js", "enabled": True}]
        self._seed_manifest(bare)
        resp = self.client.post("/api/plugins/lonely/restart", json={})
        self.assertEqual(resp.status_code, 400)

    def test_restart_stops_and_restarts(self):
        """A slotted entry should be stopped, restarted, and report restarted=True."""
        slotted = [{
            "name": "slotter",
            "slot": "hardware-tab",
            "processName": "slotter",
            "process": {"command": "node", "args": ["server.js"], "cwd": str(self.tmpdir)},
            "url": "http://127.0.0.1:19876/healthz",
            "enabled": True,
        }]
        self._seed_manifest(slotted)

        stop_calls = []
        start_calls = []

        def fake_stop(name, wait_s=3.0):
            stop_calls.append(name)
            return True

        def fake_start(entry):
            start_calls.append(entry.get("name"))
            return True

        with mock.patch.object(ppm, "stop", side_effect=fake_stop), \
                mock.patch.object(ppm, "start", side_effect=fake_start), \
                mock.patch.object(ppm.PluginProcessManager, "behind_checkout",
                                  return_value={"behind": False, "behindBy": 0,
                                                "startedAt": None,
                                                "headCommittedAt": None, "files": []}):
            resp = self.client.post("/api/plugins/slotter/restart", json={})

        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["restarted"])
        self.assertTrue(body["health"])
        self.assertFalse(body["restartNeeded"])
        self.assertEqual(body["name"], "slotter")
        self.assertEqual(stop_calls, ["slotter"])
        self.assertEqual(start_calls, ["slotter"])

    def test_restart_then_get_reports_restart_needed_false(self):
        """After a successful restart, GET /api/plugins must show restartNeeded=false for that entry."""
        slotted = [{
            "name": "slotter",
            "slot": "hardware-tab",
            "processName": "slotter",
            "process": {"command": "node", "args": ["server.js"], "cwd": str(self.tmpdir)},
            "url": "http://127.0.0.1:19876/healthz",
            "enabled": True,
        }]
        self._seed_manifest(slotted)

        with mock.patch.object(ppm, "stop", return_value=True), \
                mock.patch.object(ppm, "start", return_value=True), \
                mock.patch.object(ppm.PluginProcessManager, "behind_checkout",
                                  return_value={"behind": False, "behindBy": 0,
                                                "startedAt": None,
                                                "headCommittedAt": None, "files": []}):
            self.client.post("/api/plugins/slotter/restart", json={})

        resp = self.client.get("/api/plugins")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        entries = body["plugins"]
        self.assertEqual(len(entries), 1)
        self.assertFalse(entries[0].get("restartNeeded"))
        self.assertEqual(entries[0].get("behindBy"), 0)

    def test_behindBy_reflected_in_get_plugins(self):
        """behindBy from behind_checkout lands on the manifest entry in GET /api/plugins."""
        slotted = [{
            "name": "slotter",
            "slot": "hardware-tab",
            "processName": "slotter",
            "process": {"command": "node", "args": ["server.js"], "cwd": str(self.tmpdir)},
            "url": "http://127.0.0.1:19876/healthz",
            "enabled": True,
        }]
        self._seed_manifest(slotted)

        with mock.patch.object(ppm, "is_running", return_value=True), \
                mock.patch.object(ppm.PluginProcessManager, "behind_checkout",
                                  return_value={"behind": True, "behindBy": 7,
                                                "startedAt": "2026-01-01T00:00:00+00:00",
                                                "headCommittedAt": "2026-01-02T00:00:00+00:00",
                                                "files": []}):
            resp = self.client.get("/api/plugins")

        self.assertEqual(resp.status_code, 200)
        entries = resp.get_json()["plugins"]
        self.assertEqual(len(entries), 1)
        self.assertTrue(entries[0].get("restartNeeded"))
        self.assertEqual(entries[0].get("behindBy"), 7)


if __name__ == "__main__":
    unittest.main()
