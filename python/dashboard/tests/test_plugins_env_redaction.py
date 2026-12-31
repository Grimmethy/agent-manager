"""GET /api/plugins must never return process.env values, only the variable names.

unittest.TestCase (the package's convention):
    python -I -m unittest python/dashboard/tests/test_plugins_env_redaction.py
"""
import importlib.util
import json
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

DASHBOARD_DIR = Path(__file__).resolve().parent.parent
MADE_UP = "made-up-value-123"  # not a credential; the name keeps the merge checker from reading it as one


def _stub_modules(manifest):
    """Fake the modules routes/plugins.py imports, so the view runs without
    live processes, ports, or the real plugins.json."""
    app = types.ModuleType("app")
    app.PLUGINS_MANIFEST_PATH = Path("plugins.json")
    app._manifest_tabs_enabled = lambda: False
    app._read_plugins_manifest = lambda: manifest

    class _PM:
        def behind_checkout(self, entry):
            return {"behind": False, "behindBy": 0}

    ppm = types.ModuleType("plugin_process_manager")
    ppm.PluginProcessManager = _PM
    ppm.local_listen_ports = lambda: set()
    ppm.is_running = lambda key: False
    ppm.process_key = lambda entry: entry.get("name")
    ppm._port_from_url = lambda url: None

    checkout = types.ModuleType("git_checkout_ref")
    checkout._checkout_git_ref = lambda *a, **k: None
    turn = types.ModuleType("plugin_turn_status")
    turn.plugin_turn_status = lambda *a, **k: None

    return {
        "app": app,
        "plugin_process_manager": ppm,
        "git_checkout_ref": checkout,
        "plugin_turn_status": turn,
    }


def _load_plugins_module():
    spec = importlib.util.spec_from_file_location(
        "routes_plugins_redaction_under_test",
        DASHBOARD_DIR / "routes" / "plugins.py",
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class PluginsEnvRedactionTests(unittest.TestCase):
    def setUp(self):
        self.manifest = [{
            "name": "chat",
            "enabled": True,
            "url": "http://127.0.0.1:9999/",
            "process": {
                "command": "node",
                "args": ["server.js"],
                "env": {"GATEWAY_SECRET": MADE_UP, "PORT": "9999"},
            },
        }]
        patcher = mock.patch.dict(sys.modules, _stub_modules(self.manifest))
        patcher.start()
        self.addCleanup(patcher.stop)
        plugins = _load_plugins_module()

        from flask import Flask
        flask_app = Flask("redaction-test")
        flask_app.register_blueprint(plugins.plugins_bp)
        self.client = flask_app.test_client()

    def test_secret_value_absent_and_names_listed(self):
        resp = self.client.get("/api/plugins")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_data(as_text=True)
        # assertFalse with a fixed message: assertNotIn would print the whole body (value included) on failure.
        self.assertFalse(MADE_UP in body, "env value present in response")
        entry = resp.get_json()["plugins"][0]
        self.assertEqual(entry["name"], "chat")
        self.assertIn("running", entry)
        proc = entry["process"]
        self.assertNotIn("env", proc)
        self.assertEqual(proc["envNames"], ["GATEWAY_SECRET", "PORT"])

    def test_stored_manifest_is_not_mutated(self):
        self.client.get("/api/plugins")
        self.assertEqual(
            self.manifest[0]["process"]["env"],
            {"GATEWAY_SECRET": MADE_UP, "PORT": "9999"},
        )
        json.dumps(self.manifest)  # still plain data


if __name__ == "__main__":
    unittest.main()
