"""Owner-holds row builder (routes/owner_holds.py), 2026-11-04.

Everything the route reads is faked or lives in a temp dir: no real ledger,
no real queue, no real hub index. Run: .venv/bin/python -m unittest
tests.dashboard.test_owner_holds -v   (from the repo root)
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent / "python" / "dashboard"))

import app  # noqa: E402
from routes import owner_holds as oh  # noqa: E402

_ISO_DIR = tempfile.mkdtemp(prefix="owner-holds-tests-")
_SWITCH_DIR = os.path.join(_ISO_DIR, "switches")
os.makedirs(_SWITCH_DIR, exist_ok=True)
_ISO_ENV = mock.patch.dict(
    os.environ,
    {
        "HOME": _ISO_DIR,
        "OWNER_HOLDS_SWITCH_DIR": _SWITCH_DIR,
        "AGENT_MANAGER_PIPELINE_DIR": os.path.join(_ISO_DIR, "queue"),
        "HUB_INDEX_PATH": os.path.join(_ISO_DIR, "hub-index.json"),
        "STALLED_LEDGER_PATH": os.path.join(_ISO_DIR, "stalled-ledger.jsonl"),
        "NEEDSWORK_LEDGER_PATH": os.path.join(_ISO_DIR, "needswork-ledger.jsonl"),
    },
)


def setUpModule():
    _ISO_ENV.start()


def tearDownModule():
    _ISO_ENV.stop()


NOW = 1_800_000_000.0  # 2027-01-15T08:00:00Z
ISO = lambda secs_ago: datetime.fromtimestamp(  # noqa: E731
    NOW - secs_ago, timezone.utc
).strftime("%Y-%m-%dT%H:%M:%SZ")


def _write_json(path, data):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(data))


def _write_ledger(path, rows):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")


def _write_switch(name, disabled=True, disabled_at=None):
    p = os.path.join(_SWITCH_DIR, name)
    data = {"disabled": disabled}
    if disabled_at:
        data["disabledAt"] = disabled_at
    Path(p).write_text(json.dumps(data))


class TestOwnerHolds(unittest.TestCase):
    def setUp(self):
        # Clean up any leftover files from previous tests
        if os.path.isdir(_SWITCH_DIR):
            for f in Path(_SWITCH_DIR).iterdir():
                if f.is_file():
                    f.unlink()
        for p in [
            os.path.join(_ISO_DIR, "stalled-ledger.jsonl"),
            os.path.join(_ISO_DIR, "needswork-ledger.jsonl"),
            os.path.join(_ISO_DIR, "hub-index.json"),
        ]:
            if os.path.exists(p):
                os.unlink(p)
        ac_dir = os.path.join(_ISO_DIR, "queue", "awaiting-confirm")
        if os.path.isdir(ac_dir):
            for f in Path(ac_dir).iterdir():
                if f.is_file():
                    f.unlink()
        # Clear the cache
        oh._switch_cache.update({"key": None, "value": None, "ts": 0})

    def test_aggregates_all_five_sources(self):
        # Source 1: stalled holds
        stalled_ledger = os.path.join(_ISO_DIR, "stalled-ledger.jsonl")
        _write_ledger(
            stalled_ledger,
            [
                {
                    "at": ISO(100),
                    "mode": "on",
                    "project": "alpha",
                    "taskId": "t1",
                    "outcome": "HOLD-FOR-OWNER",
                    "phase": "result",
                }
            ],
        )

        # Source 2: needswork holds
        nw_ledger = os.path.join(_ISO_DIR, "needswork-ledger.jsonl")
        _write_ledger(
            nw_ledger,
            [
                {
                    "at": ISO(200),
                    "mode": "on",
                    "project": "beta",
                    "branch": "feature-x",
                    "sha": "s1",
                    "outcome": "HOLD-FOR-OWNER",
                    "phase": "result",
                    "question": "merge or discard?",
                }
            ],
        )

        # Source 3: awaiting-confirm task
        ac_dir = os.path.join(_ISO_DIR, "queue", "awaiting-confirm")
        os.makedirs(ac_dir, exist_ok=True)
        _write_json(os.path.join(ac_dir, "task-1.json"), {"id": "task-1", "title": "Confirm this"})

        # Source 4: hub ownerGate
        hub_idx = os.path.join(_ISO_DIR, "hub-index.json")
        _write_json(
            hub_idx,
            {
                "ownerGates": [
                    {
                        "hubId": "hub-1",
                        "title": "A hub",
                        "project": "gamma",
                        "open": True,
                        "openedAt": ISO(50),
                    }
                ]
            },
        )

        # Source 5: switch in dry-run
        _write_switch("stalled", disabled=True, disabled_at=ISO(300))

        result = oh.build_owner_holds()
        self.assertTrue(result["configured"])
        self.assertEqual(result["total"], 5)
        self.assertEqual(result["bySource"]["stalled"], 1)
        self.assertEqual(result["bySource"]["needswork"], 1)
        self.assertEqual(result["bySource"]["awaiting-confirm"], 1)
        self.assertEqual(result["bySource"]["hub-ogate"], 1)
        self.assertEqual(result["bySource"]["switch"], 1)

        sources = {r["source"] for r in result["rows"]}
        self.assertEqual(sources, {"stalled", "needswork", "awaiting-confirm", "hub-ogate", "switch"})


    def test_cache_miss_on_switch_dir_mtime(self):
        # First call: no switches, empty result
        result1 = oh.build_owner_holds()
        self.assertFalse(result1["configured"])

        # Write a switch file to change the dir's mtime
        _write_switch("stalled", disabled=True, disabled_at=ISO(100))

        # Second call: should invalidate cache and pick up the new switch
        result2 = oh.build_owner_holds()
        self.assertTrue(result2["configured"])
        self.assertEqual(result2["bySource"]["switch"], 1)

    def test_cache_hits_within_ttl(self):
        # Write a switch first
        _write_switch("stalled", disabled=True, disabled_at=ISO(100))

        result1 = oh.build_owner_holds()
        self.assertTrue(result1["configured"])

        # Immediate second call should hit cache (same result, no I/O)
        result2 = oh.build_owner_holds()
        self.assertEqual(result1["total"], result2["total"])
        self.assertEqual(result1["rows"], result2["rows"])


class ConfiguredFalse(unittest.TestCase):
    def test_nothing_present_means_not_configured(self):
        # Ensure all paths are empty/missing
        for p in [
            os.path.join(_ISO_DIR, "stalled-ledger.jsonl"),
            os.path.join(_ISO_DIR, "needswork-ledger.jsonl"),
            os.path.join(_ISO_DIR, "hub-index.json"),
        ]:
            if os.path.exists(p):
                os.unlink(p)
        ac_dir = os.path.join(_ISO_DIR, "queue", "awaiting-confirm")
        if os.path.isdir(ac_dir):
            for f in Path(ac_dir).iterdir():
                if f.is_file():
                    f.unlink()

        result = oh.build_owner_holds()
        self.assertEqual(result, {"configured": False})


class SwitchReads(unittest.TestCase):
    def test_a_switch_file_becomes_one_row(self):
        _write_switch("worker-a", disabled=True, disabled_at=ISO(500))
        _write_switch("worker-b", disabled=False)
        result = oh.build_owner_holds()
        switch_rows = [r for r in result["rows"] if r["source"] == "switch"]
        self.assertEqual(len(switch_rows), 2)
        names = {r["name"] for r in switch_rows}
        self.assertEqual(names, {"worker-a", "worker-b"})
        modes = {r["name"]: r["mode"] for r in switch_rows}
        self.assertEqual(modes["worker-a"], "dry-run")
        self.assertEqual(modes["worker-b"], "on")


class ApiEndpoint(unittest.TestCase):
    def test_api_returns_json_with_configured(self):
        from flask import Flask

        test_app = Flask(__name__)
        test_app.register_blueprint(oh.owner_holds_bp)
        with test_app.test_client() as client:
            resp = client.get("/api/owner-holds")
            self.assertEqual(resp.status_code, 200)
            data = resp.get_json()
            self.assertIn("configured", data)
