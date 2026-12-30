#!/usr/bin/env bash
# heartbeat-loop.sh -- the watchdog's own heartbeat, written on its own tick.
#
# Why (2026-12-14, measured live): queue-watcher.sh wrote instances/watchdog.json once at the top of each pass of its main loop. One pass ran its sweeps one after
# another (12 and 13 minutes each on a busy disk) and took over an hour, so the heartbeat stood still from 07:05 to after 08:13 and the dashboard read a live watchdog as stale.
#
# Usage: start_heartbeat_loop PARENT_PID INSTANCE_ID STARTED_AT
#   - needs write_heartbeat_file (scripts/lib, already sourced by queue-watcher.sh);
#   - writes the heartbeat now and then every ORC_TICK_SECS (60), whatever the caller is doing; sets HEARTBEAT_LOOP_PID;
#   - the loop ends by itself when PARENT_PID is gone, so a killed watchdog leaves nothing running for longer than a tick.

start_heartbeat_loop() {
  local parent="$1" instance="$2" started="$3"
  (
    while kill -0 "$parent" 2>/dev/null; do
      write_heartbeat_file "$instance" "idle" "" "" "" "$started"
      sleep "${ORC_TICK_SECS:-60}"
    done
  ) &
  HEARTBEAT_LOOP_PID=$!
}
