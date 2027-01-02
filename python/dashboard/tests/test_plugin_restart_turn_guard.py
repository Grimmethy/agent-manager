"""Tests for the turn guard in api_plugin_restart.

A fake plugin is a localhost HTTP server on an ephemeral port whose GET at turnStatusPath replies with a configurable
body (running, idle, malformed, non-200, or down). stop_entry and start are mocked, so no process is spawned.

unittest.TestCase classes (the package's convention); pytest collects them too:
    python -I -m pytest python/dashboard/tests/test_plugin_restart_turn_guard.py
"""
import json
import socket
import sys
import tempfile
import threading
import time
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from flask import Flask  # noqa: E402

from routes.plugins import plugins_bp  # noqa: E402

import plugin_process_manager as ppm  # noqa: E402

PLUGIN = "fake-chat-plugin"
TURN_PATH = "/api/turn-status"
SUCCESS_KEYS = {"name", "restarted", "health", "pid", "previousPids", "restartNeeded"}


class _FakePlugin:
    """A localhost plugin. reply: running | idle | malformed | non200 | down."""

    def __init__(self, reply):
        self.reply = reply
        self.hits = []
        self.server = None
        if reply == "down":
            # Bind then release an ephemeral port: nothing listens there, so the probe is refused.
            s = socket.socket()
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
            s.close()
            self.url = f"http://127.0.0.1:{port}"
            return
        plugin = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                plugin.hits.append(self.path)
                if plugin.reply == "non200":
                    code, body = 500, b"boom"
                elif plugin.reply == "malformed":
                    code, body = 200, b"not json {"
                elif plugin.reply == "running":
                    code, body = 200, json.dumps({"running": True, "text": "waiting on the local model"}).encode()
                else:
                    code, body = 200, json.dumps({"running": False}).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()


def _make_fake_app(tmpdir: Path):
    """Build a stand-in app module with the helpers the plugins routes need."""
    manifest_path = tmpdir / "plugins.json"
    manifest_path.write_text("[]", encoding="utf-8")

    fake_app = types.ModuleType("app")
    fake_app.PLUGINS_MANIFEST_PATH = manifest_path
    fake_app._read_plugins_manifest = lambda: json.loads(manifest_path.read_text(encoding="utf-8"))
    fake_app._write_plugins_manifest = lambda m: manifest_path.write_text(json.dumps(m, indent=2), encoding="utf-8")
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


class PluginRestartTurnGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.tmpdir = Path(self.tmp.name)
        self.fake_app = _make_fake_app(self.tmpdir)
        self._patch = mock.patch.dict(sys.modules, {"app": self.fake_app})
        self._patch.start()
        self.flask_app = Flask(__name__)
        self.flask_app.register_blueprint(plugins_bp)
        self.client = self.flask_app.test_client()
        self.plugins = []

    def tearDown(self):
        for p in self.plugins:
            p.close()
        self._patch.stop()
        self.tmp.cleanup()

    def _seed(self, reply, with_path=True):
        plugin = _FakePlugin(reply)
        self.plugins.append(plugin)
        entry = {
            "name": PLUGIN,
            "slot": "chat-tab",
            "processName": PLUGIN,
            "process": {"command": "node", "args": ["server.js"], "cwd": str(self.tmpdir)},
            "url": plugin.url,
            "enabled": True,
        }
        if with_path:
            entry["turnStatusPath"] = TURN_PATH
        self.fake_app._write_plugins_manifest([entry])
        return plugin

    def _post(self, query=""):
        stop_mock = mock.patch.object(ppm, "stop_entry", return_value={"stopped": True, "pids": [111]})
        start_mock = mock.patch.object(ppm, "start", return_value=True)
        behind_mock = mock.patch.object(ppm.PluginProcessManager, "behind_checkout", return_value={"behind": False})
        pid_mock = mock.patch.object(ppm, "current_pid", return_value=222)
        with stop_mock as stop, start_mock as start, behind_mock, pid_mock:
            t0 = time.monotonic()
            resp = self.client.post(f"/api/plugins/{PLUGIN}/restart{query}", json={})
            elapsed = time.monotonic() - t0
        print(f"[turn-guard] POST restart{query or ''} -> {resp.status_code} in {elapsed:.3f}s")
        return resp, stop, start

    # ---- running ----

    def test_running_without_force_is_held(self):
        self._seed("running")
        resp, stop, start = self._post()
        self.assertEqual(resp.status_code, 409)
        body = resp.get_json()
        self.assertEqual(body["error"], "turn-running")
        self.assertIs(body["turnRunning"], True)
        self.assertIsInstance(body["reason"], str)
        self.assertTrue(body["reason"].strip())
        stop.assert_not_called()
        start.assert_not_called()

    def test_running_with_force_restarts_and_reports_forced(self):
        plugin = self._seed("running")
        resp, stop, start = self._post("?force=true")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertIs(body.get("forced"), True)
        self.assertEqual(set(body.keys()), SUCCESS_KEYS | {"forced"})
        stop.assert_called_once()
        start.assert_called_once()
        self.assertEqual(len(plugin.hits), 1)

    # ---- unknown: malformed, non-200, down ----

    def test_unknown_without_force_is_held(self):
        for reply in ("malformed", "non200", "down"):
            with self.subTest(reply=reply):
                self._seed(reply)
                resp, stop, start = self._post()
                self.assertEqual(resp.status_code, 409)
                body = resp.get_json()
                self.assertEqual(body["error"], "turn-status-unknown")
                self.assertIsNone(body["turnRunning"])
                self.assertIsInstance(body["reason"], str)
                self.assertTrue(body["reason"].strip())
                stop.assert_not_called()
                start.assert_not_called()

    def test_unknown_with_force_restarts_and_reports_forced(self):
        for reply in ("malformed", "non200", "down"):
            with self.subTest(reply=reply):
                self._seed(reply)
                resp, stop, start = self._post("?force=true")
                self.assertEqual(resp.status_code, 200)
                self.assertIs(resp.get_json().get("forced"), True)
                stop.assert_called_once()

    # ---- idle ----

    def test_idle_restarts_with_exact_success_keys(self):
        plugin = self._seed("idle")
        resp, stop, start = self._post()
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(set(body.keys()), SUCCESS_KEYS)
        self.assertNotIn("forced", body)
        stop.assert_called_once()
        start.assert_called_once()
        self.assertEqual(len(plugin.hits), 1)

    # ---- no turnStatusPath ----

    def test_no_turn_status_path_skips_probe(self):
        plugin = self._seed("running", with_path=False)
        resp, stop, start = self._post()
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(set(body.keys()), SUCCESS_KEYS)
        self.assertNotIn("forced", body)
        stop.assert_called_once()
        self.assertEqual(plugin.hits, [])


if __name__ == "__main__":
    unittest.main()
