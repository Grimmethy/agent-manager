"""Tests for the Workers tab on/off switch routes: GET /api/instances carries `switchable` and `disabled` for worker lanes, and POST /api/instances/<id>/enabled
writes or removes the marker file (src/worker-switch.js). The marker directory is a temp dir through AGENT_MANAGER_DISABLED_WORKERS_DIR, and the pipeline
start/stop/restart helpers are replaced by sentinels that fail the test if they are ever called: this route must only touch a marker file.

Run: .venv/bin/python -m unittest python.dashboard.test_worker_switch_routes -v
"""
import json
import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
import worker_switch  # noqa: E402


def _never_called(name):
    def fail(*args, **kwargs):
        raise AssertionError(f"{name} must not be called by the worker switch")
    return fail


class WorkerSwitchRoutesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.inst = root / "instances"
        self.inst.mkdir()
        self.switches = root / "switches"
        now = datetime.now(timezone.utc).isoformat()
        for iid, status in (("worker-3090", "idle"), ("worker-cloud", "working"), ("reviewer", "idle")):
            (self.inst / f"{iid}.json").write_text(json.dumps({"instanceId": iid, "status": status, "lastHeartbeat": now}), encoding="utf-8")
        self._env = mock.patch.dict(os.environ, {"AGENT_MANAGER_DISABLED_WORKERS_DIR": str(self.switches)})
        self._env.start()
        self._patches = [
            mock.patch.object(app, "instances_dir", return_value=self.inst),
            mock.patch.object(app, "queue_dir", return_value=root / "queue"),
            mock.patch.object(app, "_active_project_label", return_value="p"),
            mock.patch.object(app, "_expected_instance_ids", return_value=["worker-3090", "worker-cloud", "worker-p40", "reviewer"]),
            mock.patch.object(app, "worker_lane_ids", return_value=["worker-3090", "worker-cloud", "worker-p40"]),
            mock.patch.object(app, "_restart_pipeline", _never_called("_restart_pipeline")),
            mock.patch.object(app, "_stop_pipeline", _never_called("_stop_pipeline")),
            mock.patch.object(app, "_start_pipeline", _never_called("_start_pipeline")),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._env.stop()
        self._tmp.cleanup()

    def _instances(self):
        return {i["instanceId"]: i for i in self.client.get("/api/instances").get_json()}

    def _set(self, iid, body):
        return self.client.post(f"/api/instances/{iid}/enabled", json=body)

    def test_worker_lanes_are_switchable_and_on_by_default_and_other_daemons_carry_no_switch(self):
        got = self._instances()
        for iid in ("worker-3090", "worker-cloud", "worker-p40"):
            self.assertIs(got[iid]["switchable"], True, iid)
            self.assertIs(got[iid]["disabled"], False, iid)
        self.assertNotIn("switchable", got["reviewer"])
        self.assertNotIn("disabled", got["reviewer"])

    def test_switching_off_sets_only_that_worker_creates_the_marker_and_survives_a_second_poll(self):
        r = self._set("worker-cloud", {"enabled": False})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json(), {"instanceId": "worker-cloud", "enabled": False, "disabled": True, "onUntil": None})
        self.assertTrue((self.switches / "worker-cloud").is_file())
        for _ in range(2):
            got = self._instances()
            self.assertIs(got["worker-cloud"]["disabled"], True)
            self.assertIs(got["worker-3090"]["disabled"], False)
        self.assertEqual(got["worker-cloud"]["status"], "working", "a worker still finishing a task keeps its real status; the UI reads disabled plus working as 'turning off'")

    def test_the_flag_also_shows_on_the_offline_placeholder_of_a_lane_with_no_heartbeat(self):
        self._set("worker-p40", {"enabled": False})
        got = self._instances()
        self.assertEqual(got["worker-p40"]["status"], "offline")
        self.assertIs(got["worker-p40"]["disabled"], True)

    def test_switching_on_removes_the_marker_and_is_idempotent_even_for_a_stale_or_unknown_id(self):
        self._set("worker-cloud", {"enabled": False})
        r = self._set("worker-cloud", {"enabled": True})
        self.assertEqual(r.get_json(), {"instanceId": "worker-cloud", "enabled": True, "disabled": False, "onUntil": None})
        self.assertFalse((self.switches / "worker-cloud").exists())
        self.assertEqual(self._set("worker-cloud", {"enabled": True}).status_code, 200)
        worker_switch.set_worker_enabled("worker-gone", False)
        self.assertEqual(self._set("worker-gone", {"enabled": True}).status_code, 200, "a stale marker for a lane that no longer exists can always be cleared")
        self.assertFalse((self.switches / "worker-gone").exists())

    def test_bad_bodies_are_400_and_write_nothing(self):
        for body in ({}, {"enabled": "false"}, {"enabled": 0}, {"enabled": None}, {"on": True}):
            self.assertEqual(self._set("worker-cloud", body).status_code, 400, body)
        self.assertEqual(self.client.post("/api/instances/worker-cloud/enabled", data="not json", content_type="text/plain").status_code, 400)
        self.assertFalse(self.switches.exists() and any(self.switches.iterdir()))

    def test_only_worker_lanes_can_be_switched_and_only_defined_lanes_can_be_switched_off(self):
        for iid in ("reviewer", "watchdog", "worker-3090.json", "WORKER-1"):
            self.assertEqual(self._set(iid, {"enabled": False}).status_code, 400, iid)
        self.assertEqual(self._set("worker-typo", {"enabled": False}).status_code, 404)
        self.assertFalse((self.switches / "worker-typo").exists())

    def test_when_the_lane_list_is_unknown_a_valid_worker_id_can_still_be_switched_off(self):
        with mock.patch.object(app, "worker_lane_ids", return_value=[]):
            self.assertEqual(self._set("worker-cloud", {"enabled": False}).status_code, 200)

    def _write_until(self, iid, text):
        self.switches.mkdir(parents=True, exist_ok=True)
        (self.switches / f"{iid}.until").write_text(text, encoding="utf-8")

    def test_an_on_until_time_in_the_past_lists_the_lane_as_disabled_before_its_tick_runs(self):
        self._write_until("worker-cloud", json.dumps({"until": "2020-01-01T00:00:00Z", "setAt": "2019-12-31T00:00:00Z", "source": "dashboard"}))
        got = self._instances()["worker-cloud"]
        self.assertIs(got["disabled"], True)
        self.assertEqual(got["onUntil"], "2020-01-01T00:00:00Z")
        self.assertFalse((self.switches / "worker-cloud").exists(), "the list route reads only; the lane's own tick writes the marker")

    def test_an_on_until_time_in_the_future_lists_the_lane_as_enabled(self):
        self._write_until("worker-cloud", json.dumps({"until": "2999-01-01T00:00:00Z"}))
        got = self._instances()["worker-cloud"]
        self.assertIs(got["disabled"], False)
        self.assertEqual(got["onUntil"], "2999-01-01T00:00:00Z")

    def test_a_broken_or_non_date_until_file_is_no_limit_and_never_switches_a_lane_off(self):
        self._write_until("worker-cloud", "{not json")
        self.assertIs(self._instances()["worker-cloud"]["disabled"], False)
        self._write_until("worker-cloud", json.dumps({"until": "soon"}))
        got = self._instances()["worker-cloud"]
        self.assertIs(got["disabled"], False)
        self.assertIsNone(got["onUntil"])

    def test_listing_the_workers_never_starts_node(self):
        self._set("worker-cloud", {"enabled": False})
        with mock.patch.object(worker_switch, "_run", _never_called("node (worker_switch._run)")):
            got = self._instances()
        self.assertIs(got["worker-cloud"]["disabled"], True)
        self.assertIs(got["worker-3090"]["disabled"], False)

    def test_a_broken_switch_never_hides_the_workers_tab(self):
        with mock.patch.object(worker_switch, "_run", side_effect=OSError("node missing")):
            got = self._instances()
        self.assertIs(got["worker-cloud"]["disabled"], False)
        self.assertEqual(got["worker-cloud"]["status"], "working")
        with mock.patch.object(worker_switch, "_run", side_effect=OSError("node missing")):
            self.assertEqual(self._set("worker-cloud", {"enabled": False}).status_code, 500)

    def test_the_switch_agrees_with_the_node_rule_the_worker_reads(self):
        import subprocess
        self._set("worker-cloud", {"enabled": False})
        node = lambda *a: subprocess.run(["node", str(worker_switch.SWITCH_JS), *a], capture_output=True, text=True, env=os.environ.copy())
        self.assertEqual(node("is-disabled", "worker-cloud").returncode, 0)
        self.assertEqual(json.loads(node("list").stdout), ["worker-cloud"])

    def test_switching_on_with_hours_writes_until_file_and_returns_on_until(self):
        r = self._set("worker-cloud", {"enabled": True, "hours": 2})
        self.assertEqual(r.status_code, 200)
        json_resp = r.get_json()
        self.assertEqual(json_resp["enabled"], True)
        self.assertIs(json_resp["disabled"], False)
        self.assertIn("onUntil", json_resp)
        self.assertIsNotNone(json_resp["onUntil"])
        # The .until file should exist
        self.assertTrue((self.switches / "worker-cloud.until").is_file())
        # Parse the file and verify the structure
        marker = json.loads((self.switches / "worker-cloud.until").read_text())
        self.assertIn("until", marker)
        self.assertIn("setAt", marker)
        self.assertEqual(marker["source"], "dashboard")
        # Verify the until time is approximately 2 hours from now
        from datetime import timedelta
        expected_until = datetime.now(timezone.utc) + timedelta(hours=2)
        actual_until = datetime.fromisoformat(marker["until"].replace("Z", "+00:00"))
        diff = abs((actual_until - expected_until).total_seconds())
        self.assertLess(diff, 5, "until time should be within 5 seconds of now + 2 hours")

    def test_switching_on_without_hours_clears_until_file(self):
        # First set a until time
        self._set("worker-cloud", {"enabled": True, "hours": 1})
        self.assertTrue((self.switches / "worker-cloud.until").is_file())
        # Now switch on without hours
        r = self._set("worker-cloud", {"enabled": True})
        self.assertEqual(r.status_code, 200)
        json_resp = r.get_json()
        self.assertEqual(json_resp["enabled"], True)
        self.assertIsNone(json_resp["onUntil"])
        # The .until file should be removed
        self.assertFalse((self.switches / "worker-cloud.until").exists())

    def test_switching_off_clears_until_file(self):
        # First set a until time
        self._set("worker-cloud", {"enabled": True, "hours": 1})
        self.assertTrue((self.switches / "worker-cloud.until").is_file())
        # Now switch off
        r = self._set("worker-cloud", {"enabled": False})
        self.assertEqual(r.status_code, 200)
        json_resp = r.get_json()
        self.assertEqual(json_resp["enabled"], False)
        self.assertIsNone(json_resp["onUntil"])
        # The .until file should be removed
        self.assertFalse((self.switches / "worker-cloud.until").exists())

    def test_hours_zero_returns_400_and_writes_nothing(self):
        r = self._set("worker-cloud", {"enabled": True, "hours": 0})
        self.assertEqual(r.status_code, 400)
        self.assertFalse((self.switches / "worker-cloud.until").exists())

    def test_hours_negative_returns_400_and_writes_nothing(self):
        r = self._set("worker-cloud", {"enabled": True, "hours": -1})
        self.assertEqual(r.status_code, 400)
        self.assertFalse((self.switches / "worker-cloud.until").exists())

    def test_hours_text_returns_400_and_writes_nothing(self):
        r = self._set("worker-cloud", {"enabled": True, "hours": "two"})
        self.assertEqual(r.status_code, 400)
        self.assertFalse((self.switches / "worker-cloud.until").exists())

    def test_enabled_false_with_hours_returns_400_and_writes_nothing(self):
        r = self._set("worker-cloud", {"enabled": False, "hours": 2})
        self.assertEqual(r.status_code, 400)
        self.assertFalse((self.switches / "worker-cloud.until").exists())

    def test_large_hours_value_is_accepted(self):
        r = self._set("worker-cloud", {"enabled": True, "hours": 999999})
        self.assertEqual(r.status_code, 200)
        json_resp = r.get_json()
        self.assertIn("onUntil", json_resp)
        self.assertIsNotNone(json_resp["onUntil"])
        self.assertTrue((self.switches / "worker-cloud.until").is_file())

    def test_lane_list_carries_on_until(self):
        # Set a until time for one worker
        self._set("worker-cloud", {"enabled": True, "hours": 1})
        got = self._instances()
        # worker-cloud should have onUntil
        self.assertIn("onUntil", got["worker-cloud"])
        self.assertIsNotNone(got["worker-cloud"]["onUntil"])
        # worker-3090 should have onUntil as null
        self.assertIn("onUntil", got["worker-3090"])
        self.assertIsNone(got["worker-3090"]["onUntil"])
        # reviewer should not have onUntil (not a worker)
        self.assertNotIn("onUntil", got["reviewer"])


class WorkerSwitchListingTest(unittest.TestCase):
    """disabled_workers() reads the marker directory in-process (no node start); src/worker-switch.js stays the one rule (parity) and does every write."""

    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name) / "disabled-workers"
        self.dir.mkdir()
        env = mock.patch.dict(os.environ, {"AGENT_MANAGER_DISABLED_WORKERS_DIR": str(self.dir)})
        env.start()
        self.addCleanup(env.stop)
        run = mock.patch.object(worker_switch, "_run", _never_called("node (worker_switch._run)"))
        run.start()
        self.addCleanup(run.stop)

    def test_lists_the_valid_worker_markers_without_starting_node(self):
        for name in ("worker-3090", "worker-cloud", "worker-p40"):
            (self.dir / name).write_text("{}")
        self.assertEqual(worker_switch.disabled_workers(), {"worker-3090", "worker-cloud", "worker-p40"})

    def test_ignores_names_that_are_not_worker_lanes(self):
        for name in ("reviewer", "watchdog", "worker-", "Worker-1", "worker-a.json", "worker-a b", "worker-é", ".hidden", "worker-ok"):
            (self.dir / name).write_text("{}")
        self.assertEqual(worker_switch.disabled_workers(), {"worker-ok"})

    def test_a_name_with_a_trailing_newline_is_not_a_worker(self):
        (self.dir / "worker-nl\n").write_text("{}")
        self.assertEqual(worker_switch.disabled_workers(), set())
        self.assertFalse(worker_switch.is_switchable("worker-nl\n"))
        self.assertTrue(worker_switch.is_switchable("worker-nl"))

    def test_a_missing_or_unreadable_directory_is_an_empty_set(self):
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_DISABLED_WORKERS_DIR": str(self.dir / "nope")}):
            self.assertEqual(worker_switch.disabled_workers(), set())
        (self.dir / "afile").write_text("x")
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_DISABLED_WORKERS_DIR": str(self.dir / "afile")}):
            self.assertEqual(worker_switch.disabled_workers(), set())

    def test_the_default_directory_is_under_home_and_a_blank_override_means_the_default(self):
        home = Path(self._tmp.name) / "home"
        default = home / ".local" / "state" / "agent-manager" / "disabled-workers"
        default.mkdir(parents=True)
        (default / "worker-home").write_text("{}")
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_DISABLED_WORKERS_DIR": "   ", "HOME": str(home)}):
            self.assertEqual(worker_switch.switch_dir(), str(default))
            self.assertEqual(worker_switch.disabled_workers(), {"worker-home"})
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_DISABLED_WORKERS_DIR": str(self.dir)}):
            self.assertEqual(worker_switch.switch_dir(), str(self.dir))

    def test_agrees_with_the_node_list_command_the_worker_rule_lives_in(self):
        import shutil
        import subprocess
        if not shutil.which("node"):
            self.skipTest("node not installed")
        for name in ("worker-3090", "worker-cloud", "reviewer", "worker-", "worker-X", "worker-a1"):
            (self.dir / name).write_text("{}")
        out = subprocess.run(["node", str(worker_switch.SWITCH_JS), "list"], capture_output=True, text=True, env=os.environ.copy(), timeout=20).stdout
        self.assertEqual(worker_switch.disabled_workers(), set(json.loads(out)))
        self.assertEqual(worker_switch.switch_dir(), subprocess.run(["node", str(worker_switch.SWITCH_JS), "dir"], capture_output=True, text=True, env=os.environ.copy(), timeout=20).stdout.strip())


if __name__ == "__main__":
    unittest.main()
