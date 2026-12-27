"""Tests for app.py's pipeline liveness checks (_pipeline_running / _pipeline_stoppable /
_pid_alive), hardened 2026-08-30 after a live incident: worker-1 sat status:"queued"
blocked on the model lock for longer than OTHER_STALE_SECONDS behind a wedged
local-agentic pass. Its heartbeat legitimately stops updating while blocked, so the
fresh-heartbeat check alone reported the whole running pipeline as stopped -- and the
dashboard, which only renders its Stop button when running is true, was stuck showing
"Start Pipeline" with no way to stop the real pipeline.

Run: .venv/bin/python -m unittest python.dashboard.test_pipeline_running -v
"""
import json
import os
import sys
import unittest
from datetime import datetime, timezone, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


def _hb(inst_dir, name, *, status, age_seconds, pid):
    ts = (datetime.now(timezone.utc) - timedelta(seconds=age_seconds)).isoformat().replace("+00:00", "Z")
    (inst_dir / f"{name}.json").write_text(json.dumps({
        "instanceId": name, "pid": pid, "status": status,
        "lastHeartbeat": ts, "stateSince": ts,
    }), encoding="utf-8")


class PidAliveTest(unittest.TestCase):
    def test_live_pid_is_alive(self):
        self.assertTrue(app._pid_alive(os.getpid()))

    def test_missing_pid_is_not_alive(self):
        self.assertFalse(app._pid_alive(2_000_000_000))

    def test_garbage_pid_is_not_alive_rather_than_raising(self):
        self.assertFalse(app._pid_alive("not-a-pid"))
        self.assertFalse(app._pid_alive(None))


class PipelineRunningTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.inst = Path(self._tmp.name) / "instances"
        self.inst.mkdir()
        p = mock.patch.object(app, "instances_dir", return_value=self.inst)
        p.start()
        self.addCleanup(p.stop)
        # No real daemon process scan in these unit tests unless a case opts in.
        p2 = mock.patch.object(app, "_pipeline_daemon_pids", return_value=[])
        p2.start()
        self.addCleanup(p2.stop)
        # Lane ids come from src/lanes.js; pin them so the test never shells out.
        p3 = mock.patch.object(app, "worker_lane_ids", return_value=["worker-3090"])
        p3.start()
        self.addCleanup(p3.stop)
        self.addCleanup(self._tmp.cleanup)

    def test_fresh_worker_heartbeat_means_running(self):
        _hb(self.inst, "worker-3090", status="working", age_seconds=5, pid=os.getpid())
        self.assertTrue(app._pipeline_running())

    def test_stale_queued_heartbeat_but_live_pid_still_counts_as_running(self):
        # The incident: queued > OTHER_STALE_SECONDS, but the worker process is alive.
        _hb(self.inst, "worker-3090", status="queued",
            age_seconds=app.OTHER_STALE_SECONDS + 300, pid=os.getpid())
        self.assertTrue(app._pipeline_running(), "a blocked-but-alive worker is a running pipeline")
        self.assertTrue(app._pipeline_stoppable())

    def test_stale_heartbeat_with_dead_pid_and_no_daemons_is_not_running(self):
        _hb(self.inst, "worker-3090", status="queued",
            age_seconds=app.OTHER_STALE_SECONDS + 300, pid=2_000_000_000)
        self.assertFalse(app._pipeline_running())
        self.assertFalse(app._pipeline_stoppable())

    def test_worker1_heartbeat_missing_but_a_sibling_pid_is_live(self):
        _hb(self.inst, "reviewer", status="idle", age_seconds=9999, pid=os.getpid())
        self.assertTrue(app._pipeline_running())

    def test_running_and_stoppable_fall_through_to_a_real_daemon_scan_with_no_heartbeats(self):
        # instances/ has no heartbeat files at all -- only the process scan can save this.
        with mock.patch.object(app, "_pipeline_daemon_pids", return_value=[os.getpid()]):
            self.assertTrue(app._pipeline_running())
            self.assertTrue(app._pipeline_stoppable())

    def test_fresh_working_heartbeat_with_dead_owner_is_not_running(self):
        # The 2026-10-08 incident: pipeline stopped mid-draft; the last heartbeat said "working"
        # and stayed "fresh" for WORKING_STALE_SECONDS, so start was refused for ~20 min.
        _hb(self.inst, "worker-3090", status="working", age_seconds=30, pid=2_000_000_000)
        self.assertFalse(app._pipeline_running())

    def test_fresh_heartbeat_dead_child_pid_but_live_daemon_is_running(self):
        # `pid` is the per-call child (gone between calls); `daemonPid` is the lane's loop.
        _hb(self.inst, "worker-3090", status="working", age_seconds=30, pid=2_000_000_000)
        hb = json.loads((self.inst / "worker-3090.json").read_text())
        hb["daemonPid"] = os.getpid()
        (self.inst / "worker-3090.json").write_text(json.dumps(hb), encoding="utf-8")
        self.assertTrue(app._pipeline_running())

    def test_fresh_heartbeat_dead_daemon_but_a_stray_live_child_still_counts_as_running(self):
        _hb(self.inst, "worker-3090", status="working", age_seconds=30, pid=os.getpid())
        hb = json.loads((self.inst / "worker-3090.json").read_text())
        hb["daemonPid"] = 2_000_000_000
        (self.inst / "worker-3090.json").write_text(json.dumps(hb), encoding="utf-8")
        # the fallback loop still sees a live `pid`, so this is "running" -- a stray live child
        # is a real process the Stop button must be able to kill.
        self.assertTrue(app._pipeline_running())

    def test_fresh_heartbeat_with_no_recorded_pid_keeps_trusting_the_timestamp(self):
        ts = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        (self.inst / "worker-3090.json").write_text(json.dumps({
            "instanceId": "worker-3090", "status": "working", "lastHeartbeat": ts}), encoding="utf-8")
        self.assertTrue(app._pipeline_running())

    def test_fresh_heartbeat_dead_owner_but_a_daemon_process_exists_is_running(self):
        # mid-restart: old heartbeat's owner is dead, the replacement daemon is up but has not
        # written yet -- the process scan keeps this from reading as "stopped".
        _hb(self.inst, "worker-3090", status="working", age_seconds=30, pid=2_000_000_000)
        with mock.patch.object(app, "_pipeline_daemon_pids", return_value=[os.getpid()]):
            self.assertTrue(app._pipeline_running())

    def test_status_endpoint_exposes_stoppable(self):
        _hb(self.inst, "worker-3090", status="queued",
            age_seconds=app.OTHER_STALE_SECONDS + 300, pid=os.getpid())
        client = app.app.test_client()
        body = client.get("/api/pipeline/status").get_json()
        self.assertIn("stoppable", body)
        self.assertTrue(body["stoppable"])


class ApplyFieldsStatusTest(unittest.TestCase):
    """GET /api/pipeline/status reports applyMode and applyRepoRoot for the active project's registry entry."""

    BASE_KEYS = {"activeRepoRoot", "running", "drains", "registeredProjects", "parseFailures",
                 "stoppable", "includeApply", "skipPush"}

    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name) / "repo"
        self.root.mkdir()
        self.inst = Path(self._tmp.name) / "instances"
        self.inst.mkdir()
        for target, kwargs in [
            ("instances_dir", {"return_value": self.inst}),
            ("_pipeline_daemon_pids", {"return_value": []}),
            ("worker_lane_ids", {"return_value": ["worker-3090"]}),
            ("get_active_repo_root", {"return_value": str(self.root)}),
        ]:
            p = mock.patch.object(app, target, **kwargs)
            p.start()
            self.addCleanup(p.stop)

    def _status(self, entries):
        with mock.patch.object(app, "read_project_registry", return_value=entries):
            return app.app.test_client().get("/api/pipeline/status").get_json()

    def _entry(self, **extra):
        return {"repoRoot": str(self.root), "pipelineDir": str(self.root / "queue"),
                "domainsPath": str(self.root / "task-domains.json"), "label": "repo", **extra}

    def test_dedicated_registry_value_reports_dedicated(self):
        body = self._status([self._entry(applyMode="dedicated")])
        self.assertEqual(body["applyMode"], "dedicated")

    def test_any_other_or_absent_value_reports_in_place(self):
        for value in ["in-place", "Dedicated", " dedicated", ""]:
            with self.subTest(applyMode=value):
                body = self._status([self._entry(applyMode=value)])
                self.assertEqual(body["applyMode"], "in-place")
        self.assertEqual(self._status([self._entry()])["applyMode"], "in-place")

    def test_applyRepoRoot_is_reported_as_the_hand_set_string(self):
        body = self._status([self._entry(applyRepoRoot="/data/apply-clone")])
        self.assertEqual(body["applyRepoRoot"], "/data/apply-clone")

    def test_applyRepoRoot_is_empty_when_registry_has_none(self):
        self.assertEqual(self._status([self._entry()])["applyRepoRoot"], "")

    def test_key_set_is_base_plus_the_two_apply_fields(self):
        body = self._status([self._entry(applyMode="dedicated", applyRepoRoot="/data/apply-clone")])
        self.assertEqual(set(body), self.BASE_KEYS | {"applyMode", "applyRepoRoot"})


if __name__ == "__main__":
    unittest.main()
