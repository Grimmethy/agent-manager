"""Tests for the nav usage store: roll-off, atomic write, concurrency, restart.

These tests exercise the core store functions in `nav_usage` directly (for unit-level
coverage of roll-off and atomic write) and the HTTP routes via Flask's test client
(for concurrency and restart coverage, which require the app context and route
registration).
"""

import json
import os
import sys
import tempfile
import threading
import time
from datetime import date, timedelta, timezone
from pathlib import Path

import pytest

# Add the dashboard directory to the path so we can import app and nav_usage
sys.path.insert(0, str(Path(__file__).parent))

from nav_usage import (
    apply_batch,
    load,
    prune,
    record_batch,
    write_atomic,
)
import app as dashboard_app


@pytest.fixture
def tmp_state_path(tmp_path):
    """Return a path to a state file inside a temp directory."""
    return str(tmp_path / "nav_usage_state.json")


@pytest.fixture
def flask_app(tmp_state_path):
    """Create a Flask app with the nav usage state path configured."""
    dashboard_app.app.config["NAV_USAGE_STATE_PATH"] = tmp_state_path
    return dashboard_app.app


def _make_state_with_day(days_back, tab_key="test-tab", opens=1, visible_ms=100):
    """Build a state dict with a single entry for `days_back` days ago."""
    today = date.today()
    day_key = (today - timedelta(days=days_back)).isoformat()
    return {day_key: {tab_key: {"opens": opens, "visibleMs": visible_ms}}}


# -----------------------------------------------------------------------------
# Roll-off tests
# -----------------------------------------------------------------------------

def test_day_six_back_is_kept(tmp_state_path):
    """Data from 6 days ago should be kept (within the 7-day window)."""
    today = date.today().isoformat()
    # Include today in the state so prune has something to keep
    state = {today: {"test-tab": {"opens": 0, "visibleMs": 0}}}
    state.update(_make_state_with_day(days_back=6))
    prune(state, today)
    assert (date.today() - timedelta(days=6)).isoformat() in state


def test_day_seven_back_is_dropped(tmp_state_path):
    """Data from 7 days ago should be dropped (outside the 7-day window)."""
    today = date.today().isoformat()
    # Include today in the state so prune has something to keep
    state = {today: {"test-tab": {"opens": 0, "visibleMs": 0}}}
    state.update(_make_state_with_day(days_back=7))
    prune(state, today)
    assert (date.today() - timedelta(days=7)).isoformat() not in state


def test_day_eight_back_is_dropped(tmp_state_path):
    """Data from 8 days ago should be dropped."""
    today = date.today().isoformat()
    # Include today in the state so prune has something to keep
    state = {today: {"test-tab": {"opens": 0, "visibleMs": 0}}}
    state.update(_make_state_with_day(days_back=8))
    prune(state, today)
    assert (date.today() - timedelta(days=8)).isoformat() not in state


def test_prune_keeps_seven_days_inclusive_of_today(tmp_state_path):
    """The 7-day window includes today and the 6 prior days."""
    today = date.today().isoformat()
    state = {}
    for days_back in range(7):
        day_key = (date.today() - timedelta(days=days_back)).isoformat()
        state[day_key] = {"test-tab": {"opens": 1, "visibleMs": 100}}
    prune(state, today)
    assert len(state) == 7
    assert today in state
    assert (date.today() - timedelta(days=6)).isoformat() in state


# -----------------------------------------------------------------------------
# Atomic write tests
# -----------------------------------------------------------------------------

def test_write_atomic_creates_file(tmp_state_path):
    """A successful write creates the state file with valid JSON."""
    state = {"2026-01-01": {"tab": {"opens": 1, "visibleMs": 100}}}
    write_atomic(tmp_state_path, state)
    assert os.path.exists(tmp_state_path)
    loaded = json.loads(Path(tmp_state_path).read_text())
    assert loaded == state


def test_write_atomic_no_partial_on_failure(monkeypatch, tmp_state_path):
    """A simulated failure between temp write and os.replace leaves the original intact."""
    # Write an initial state
    initial_state = {"2026-01-01": {"tab": {"opens": 1, "visibleMs": 100}}}
    write_atomic(tmp_state_path, initial_state)

    # Now simulate a failure during write_atomic
    original_replace = os.replace

    def failing_replace(src, dst):
        if dst == tmp_state_path:
            raise OSError("Simulated failure")
        return original_replace(src, dst)

    monkeypatch.setattr(os, "replace", failing_replace)

    # Try to write a new state - this should fail
    new_state = {"2026-01-02": {"tab": {"opens": 2, "visibleMs": 200}}}
    with pytest.raises(OSError, match="Simulated failure"):
        write_atomic(tmp_state_path, new_state)

    # The original file should still be intact
    loaded = json.loads(Path(tmp_state_path).read_text())
    assert loaded == initial_state


def test_write_atomic_no_partial_on_any_exception(monkeypatch, tmp_state_path):
    """Any exception during write_atomic should leave the original file intact."""
    initial_state = {"2026-01-01": {"tab": {"opens": 1, "visibleMs": 100}}}
    write_atomic(tmp_state_path, initial_state)

    # Simulate a failure during os.fsync
    original_fsync = os.fsync

    def failing_fsync(fd):
        raise OSError("Simulated fsync failure")

    monkeypatch.setattr(os, "fsync", failing_fsync)

    new_state = {"2026-01-02": {"tab": {"opens": 2, "visibleMs": 200}}}
    with pytest.raises(OSError, match="Simulated fsync failure"):
        write_atomic(tmp_state_path, new_state)

    # The original file should still be intact
    loaded = json.loads(Path(tmp_state_path).read_text())
    assert loaded == initial_state


# -----------------------------------------------------------------------------
# Concurrency tests
# -----------------------------------------------------------------------------

def test_concurrent_posts_sum_correctly(tmp_state_path):
    """N threads posting batches should result in the sum of all opens/visibleMs."""
    num_threads = 10
    items_per_thread = 5
    tab_key = "concurrent-tab"

    threads = []
    errors = []

    def worker(thread_id):
        try:
            batch = [
                {"tabKey": tab_key, "opens": 1, "visibleMs": 100}
                for _ in range(items_per_thread)
            ]
            record_batch(tmp_state_path, batch, date.today().isoformat())
        except Exception as exc:
            errors.append(exc)

    for i in range(num_threads):
        t = threading.Thread(target=worker, args=(i,))
        threads.append(t)

    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors, f"Threads raised errors: {errors}"

    # Load the final state
    state = load(tmp_state_path)
    today = date.today().isoformat()
    assert today in state
    bucket = state[today].get(tab_key, {})
    expected_opens = num_threads * items_per_thread
    expected_visible_ms = num_threads * items_per_thread * 100
    assert bucket.get("opens") == expected_opens, f"Expected {expected_opens}, got {bucket.get('opens')}"
    assert bucket.get("visibleMs") == expected_visible_ms, f"Expected {expected_visible_ms}, got {bucket.get('visibleMs')}"


def test_concurrent_posts_different_tabs(tmp_state_path):
    """Multiple threads posting for different tabs should keep counts separate."""
    num_tabs = 5
    items_per_tab = 3

    threads = []
    errors = []

    def worker(tab_id):
        try:
            tab_key = f"tab-{tab_id}"
            batch = [
                {"tabKey": tab_key, "opens": 1, "visibleMs": 50}
                for _ in range(items_per_tab)
            ]
            record_batch(tmp_state_path, batch, date.today().isoformat())
        except Exception as exc:
            errors.append(exc)

    for i in range(num_tabs):
        t = threading.Thread(target=worker, args=(i,))
        threads.append(t)

    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors, f"Threads raised errors: {errors}"

    state = load(tmp_state_path)
    today = date.today().isoformat()
    assert today in state
    assert len(state[today]) == num_tabs
    for tab_id in range(num_tabs):
        tab_key = f"tab-{tab_id}"
        bucket = state[today].get(tab_key, {})
        assert bucket.get("opens") == items_per_tab
        assert bucket.get("visibleMs") == items_per_tab * 50


# -----------------------------------------------------------------------------
# Restart test
# -----------------------------------------------------------------------------

def test_restart_preserves_state(flask_app, tmp_state_path):
    """Write via POST, then GET /api/nav/state should return the same counts."""
    tab_key = "restart-tab"
    batch = [{"tabKey": tab_key, "opens": 5, "visibleMs": 500}]

    # Write via POST
    with flask_app.test_client() as client:
        resp = client.post(
            "/api/nav/usage",
            json={"batch": batch},
        )
        assert resp.status_code == 200, f"POST failed: {resp.data}"

    # Build a fresh app client (simulates restart)
    fresh_app = dashboard_app.Flask(__name__)
    fresh_app.config["NAV_USAGE_STATE_PATH"] = tmp_state_path
    # Re-register the blueprint
    from nav_usage import nav_bp
    fresh_app.register_blueprint(nav_bp)

    with fresh_app.test_client() as client:
        resp = client.get("/api/nav/state")
        assert resp.status_code == 200, f"GET failed: {resp.data}"
        state = resp.get_json()
        today = date.today().isoformat()
        assert today in state
        bucket = state[today].get(tab_key, {})
        assert bucket.get("opens") == 5
        assert bucket.get("visibleMs") == 500


def test_restart_after_multiple_posts(flask_app, tmp_state_path):
    """Multiple POSTs followed by a restart should preserve all counts."""
    batches = [
        [{"tabKey": "tab-a", "opens": 1, "visibleMs": 100}],
        [{"tabKey": "tab-b", "opens": 2, "visibleMs": 200}],
        [{"tabKey": "tab-a", "opens": 3, "visibleMs": 300}],
    ]

    with flask_app.test_client() as client:
        for batch in batches:
            resp = client.post("/api/nav/usage", json={"batch": batch})
            assert resp.status_code == 200, f"POST failed: {resp.data}"

    # Restart
    fresh_app = dashboard_app.Flask(__name__)
    fresh_app.config["NAV_USAGE_STATE_PATH"] = tmp_state_path
    from nav_usage import nav_bp
    fresh_app.register_blueprint(nav_bp)

    with fresh_app.test_client() as client:
        resp = client.get("/api/nav/state")
        assert resp.status_code == 200
        state = resp.get_json()
        today = date.today().isoformat()
        assert today in state
        assert state[today]["tab-a"]["opens"] == 4  # 1 + 3
        assert state[today]["tab-a"]["visibleMs"] == 400
        assert state[today]["tab-b"]["opens"] == 2
        assert state[today]["tab-b"]["visibleMs"] == 200


# -----------------------------------------------------------------------------
# Integration: record_batch with prune
# -----------------------------------------------------------------------------

def test_record_batch_applies_and_prunes(tmp_state_path):
    """record_batch should apply the batch and prune old days."""
    today_str = date.today().isoformat()
    batch = [{"tabKey": "test-tab", "opens": 1, "visibleMs": 100}]

    # Write data for 7 days ago (should be pruned)
    old_state = {
        (date.today() - timedelta(days=7)).isoformat(): {
            "old-tab": {"opens": 10, "visibleMs": 1000}
        }
    }
    write_atomic(tmp_state_path, old_state)

    # Now record a batch for today
    record_batch(tmp_state_path, batch, today_str)

    # Load and verify
    state = load(tmp_state_path)
    assert today_str in state
    assert (date.today() - timedelta(days=7)).isoformat() not in state
    assert state[today_str]["test-tab"]["opens"] == 1


def test_record_batch_rejects_invalid_batch(tmp_state_path):
    """An invalid batch should raise NavUsageValidationError without writing."""
    from nav_usage import NavUsageValidationError

    initial_state = {"2026-01-01": {"tab": {"opens": 1, "visibleMs": 100}}}
    write_atomic(tmp_state_path, initial_state)

    invalid_batch = [{"tabKey": "", "opens": 1, "visibleMs": 100}]  # empty tabKey
    with pytest.raises(NavUsageValidationError):
        record_batch(tmp_state_path, invalid_batch, date.today().isoformat())

    # Original file should be unchanged
    loaded = json.loads(Path(tmp_state_path).read_text())
    assert loaded == initial_state
