"""Tests for the plugin restart route and behindBy count.

unittest.TestCase classes (the package's convention); pytest collects them too:
    python -I -m pytest python/dashboard/tests/test_plugin_restart.py
"""
import json
import os
import sys
import threading
import socket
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


def _free_port():
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _spawn_http_server(port, cwd):
    """A real process serving 127.0.0.1:<port>, started outside plugin_process_manager (no pidfile), like a plugin
    server started before the dashboard. Waits until it listens."""
    import socket
    import subprocess
    import time
    proc = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"], cwd=cwd,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.time() + 10
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return proc
        except OSError:
            time.sleep(0.05)
    proc.kill()
    raise RuntimeError("test server did not start")


class UntrackedPluginRestartTests(unittest.TestCase):
    """2026-12-08: featureforge (no slot, no processName, server started before the dashboard) could not be restarted:
    the route answered 400 and the owner had to `kill` the pid from a shell."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.tmpdir = Path(self.tmp.name)
        self.fake_app = _make_fake_app(self.tmpdir)
        self._patch = mock.patch.dict(sys.modules, {"app": self.fake_app})
        self._patch.start()
        self._pid_dir = mock.patch.object(ppm, "PID_DIR", self.tmpdir / "pids")
        self._log_dir = mock.patch.object(ppm, "LOG_DIR", self.tmpdir / "logs")
        self._pid_dir.start()
        self._log_dir.start()
        self.flask_app = Flask(__name__)
        self.flask_app.register_blueprint(plugins_bp)
        self.client = self.flask_app.test_client()
        self.port = _free_port()
        self.procs = []

    def tearDown(self):
        for proc in self.procs:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        pid = ppm._read_pid("ffish")
        if pid:
            try:
                os.kill(pid, 9)
                os.waitpid(pid, 0)
            except OSError:
                pass
        self._pid_dir.stop()
        self._log_dir.stop()
        self._patch.stop()
        self.tmp.cleanup()

    def _entry(self, args=None):
        return {
            "name": "ffish",
            "registerPath": "/x/register.js",
            "enabled": True,
            "url": f"http://localhost:{self.port}",
            "process": {"command": sys.executable,
                        "args": args or ["-m", "http.server", str(self.port), "--bind", "127.0.0.1"],
                        "cwd": str(self.tmpdir), "healthPath": "/"},
        }

    def test_a_restart_waits_until_the_old_server_has_let_go_of_its_port(self):
        """2026-12-30: the old process counted as gone while its port still answered, start() refused, the plugin stayed down."""
        held = []

        def stop_with_the_port_still_held(name, wait_s=3.0):
            held.append(socket.create_server(("127.0.0.1", self.port)))
            threading.Timer(0.5, held[0].close).start()
            return True

        entry = self._entry()
        with mock.patch.object(ppm, "stop", stop_with_the_port_still_held), mock.patch.object(ppm, "is_running", lambda key: not held), \
                mock.patch.object(ppm, "_read_pid", lambda key: 1), mock.patch.object(ppm, "find_serving_pid", lambda e: None):
            self.assertTrue(ppm.stop_entry(entry)["stopped"])
        self.assertFalse(ppm._port_in_use(self.port), "stop_entry came back while the port still answered")

    def test_a_port_that_stays_taken_ends_the_wait(self):
        with socket.create_server(("127.0.0.1", self.port)):
            self.assertFalse(ppm._wait_port_free(self._entry(), 0.2))
        self.assertTrue(ppm._wait_port_free(self._entry(), 0.2))
        self.assertTrue(ppm._wait_port_free({"name": "no address"}, 0.2))

    def test_find_serving_pid_finds_an_untracked_process_by_its_port_and_command(self):
        proc = _spawn_http_server(self.port, self.tmpdir)
        self.procs.append(proc)
        self.assertEqual(ppm.find_serving_pid(self._entry()), proc.pid)

    def test_find_serving_pid_refuses_a_listener_whose_command_is_not_the_entry(self):
        """The tailnet gateway shape: something else holds the port; it must never be the one stopped."""
        proc = _spawn_http_server(self.port, self.tmpdir)
        self.procs.append(proc)
        other = self._entry(args=["server/app.py"])
        self.assertIsNone(ppm.find_serving_pid(other))

    def test_find_serving_pid_refuses_a_listener_with_the_same_args_but_another_command(self):
        proc = _spawn_http_server(self.port, self.tmpdir)
        self.procs.append(proc)
        other = self._entry()
        other["process"]["command"] = "/usr/bin/node"
        self.assertIsNone(ppm.find_serving_pid(other))

    def test_find_serving_pid_ignores_a_listener_on_a_non_loopback_address(self):
        """The tailnet gateway listens on the tailnet address, not 127.0.0.1; 127.0.0.2 stands in for it here."""
        self.assertIsNone(ppm.find_serving_pid(self._entry()))
        args = ["-m", "http.server", str(self.port), "--bind", "127.0.0.2"]
        import subprocess
        import socket
        import time
        proc = subprocess.Popen([sys.executable, *args], cwd=self.tmpdir,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.procs.append(proc)
        deadline = time.time() + 10
        while time.time() < deadline:
            try:
                with socket.create_connection(("127.0.0.2", self.port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)
        self.assertIsNone(ppm.find_serving_pid(self._entry(args=args)))
        self.assertFalse(ppm.port_listening_locally(self.port))

    def test_restart_route_stops_an_untracked_server_and_starts_a_tracked_one(self):
        proc = _spawn_http_server(self.port, self.tmpdir)
        self.procs.append(proc)
        self.fake_app._write_plugins_manifest([self._entry()])
        self.fake_app._wait_for_plugin_health = lambda entry: True
        with mock.patch.object(ppm.PluginProcessManager, "behind_checkout",
                               return_value={"behind": False, "behindBy": 0}):
            resp = self.client.post("/api/plugins/ffish/restart", json={})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertTrue(body["restarted"])
        self.assertIn(proc.pid, body["previousPids"])
        proc.wait(timeout=10)
        self.assertIsNotNone(proc.returncode)
        self.assertIsNotNone(body["pid"])
        self.assertNotEqual(body["pid"], proc.pid)
        self.assertEqual(ppm._read_pid("ffish"), body["pid"])

    def test_restart_without_a_process_block_is_400_and_listed_as_not_restartable(self):
        self.fake_app._write_plugins_manifest([{"name": "tabonly", "registerPath": "/x/register.js", "enabled": True}])
        resp = self.client.post("/api/plugins/tabonly/restart", json={})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("no process block", resp.get_data(as_text=True))
        listed = self.client.get("/api/plugins").get_json()["plugins"][0]
        self.assertFalse(listed["restartable"])

    def test_list_reports_a_process_entry_running_when_its_port_answers(self):
        self.fake_app._write_plugins_manifest([self._entry()])
        listed = self.client.get("/api/plugins").get_json()["plugins"][0]
        self.assertTrue(listed["restartable"])
        self.assertFalse(listed["running"])
        self.procs.append(_spawn_http_server(self.port, self.tmpdir))
        listed = self.client.get("/api/plugins").get_json()["plugins"][0]
        self.assertTrue(listed["running"])

    def test_status_probe_reads_health_path_from_the_process_block(self):
        self.procs.append(_spawn_http_server(self.port, self.tmpdir))
        (self.tmpdir / "api").mkdir()
        (self.tmpdir / "api" / "health").write_text("ok")
        entry = self._entry()
        entry["process"]["healthPath"] = "/api/health"
        self.fake_app._write_plugins_manifest([entry])
        body = self.client.get(f"/api/plugins/ffish/status").get_json()
        self.assertTrue(body["running"])
        entry["process"]["healthPath"] = "/healthz"
        self.fake_app._write_plugins_manifest([entry])
        self.assertFalse(self.client.get("/api/plugins/ffish/status").get_json()["running"])


if __name__ == "__main__":
    unittest.main()
