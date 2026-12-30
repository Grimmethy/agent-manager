#!/usr/bin/env bash
# plugin-watchdog-loop.sh -- run the plugins' watchdog scripts (the worker triggers) on their own tick.
#
# Why (2026-12-14, measured live): queue-watcher.sh ran them once per pass of its main loop, behind sweeps that run one after another. On a busy disk one pass took
# over an hour, and for all of it no trigger started its worker (every trigger heartbeat stood still from 07:40 to after 09:00).
#
# Usage: start_plugin_watchdog_loop RUNNER PARENT_PID
#   - starts RUNNER (run-plugin-watchdog-scripts.sh) in the background now and then every ORC_TICK_SECS (60), whatever the caller is doing; sets
#     PLUGIN_WATCHDOG_LOOP_PID;
#   - one copy of RUNNER at a time: the next tick starts only after the last one ended;
#   - the loop ends by itself when PARENT_PID is gone, so a killed watchdog leaves nothing running for longer than a tick.

start_plugin_watchdog_loop() {
  local runner="$1" parent="$2"
  (
    while kill -0 "$parent" 2>/dev/null; do
      HOME_LOGS="${HOME_LOGS:-}" PACKAGE_SRC_DIR="${PACKAGE_SRC_DIR:-}" bash "$runner"
      sleep "${ORC_TICK_SECS:-60}"
    done
  ) &
  PLUGIN_WATCHDOG_LOOP_PID=$!
}
