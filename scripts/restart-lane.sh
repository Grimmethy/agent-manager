#!/usr/bin/env bash
# restart-lane.sh <lane id>   (HUB1316, 2026-12-08)
#
# A planned restart of ONE worker lane, so merged lane code goes live without anyone running `kill` in a shell:
#   1. finds the lane's daemon pid (heartbeat daemonPid, else pid, else its pidfile) and checks that pid really is
#      `local-worker.sh <lane id>` (/proc/<pid>/cmdline); anything else is refused and nothing is signalled,
#   2. writes the restart marker instances/<lane>.restart (the lane's SIGTERM trap then writes status 'restarting'),
#   3. sends SIGTERM to that one pid. The lane finishes its exit; the watchdog (src/dead-process-check.js) sees the
#      marker and starts the lane again at its next tick, without the 300 s stale wait, and removes the marker.
# Prints one JSON line: {"ok":true,"lane":...,"pid":<old pid>,"marker":...} or {"ok":false,"error":...} (exit 1).
# Used by the dashboard route POST /api/instances/<lane>/restart (the Workers tab Restart button).
set -u
lane="${1:-}"
fail() { printf '{"ok":false,"lane":"%s","error":"%s"}\n' "$lane" "$1"; exit 1; }
[[ "$lane" =~ ^worker-[A-Za-z0-9._-]+$ ]] || fail "usage: restart-lane.sh worker-<id>"

HERE="$(cd "$(dirname "$0")" && pwd)"
PIPELINE_DIR="${AGENT_MANAGER_PIPELINE_DIR:-${AGENT_MANAGER_REPO_ROOT:-$HERE/..}}"
INSTANCES_DIR="${AGENT_MANAGER_INSTANCES_DIR:-$PIPELINE_DIR/instances}"
PID_DIR="${AGENT_MANAGER_PID_DIR:-$HOME/.local/state/agent-manager/pids}"

pid="$(node -e 'try { const h = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(h.daemonPid || h.pid || "")); } catch (e) {}' "$INSTANCES_DIR/$lane.json" 2>/dev/null)"
[[ -n "$pid" ]] || pid="$(cat "$PID_DIR/$lane.pid" 2>/dev/null)"
[[ "$pid" =~ ^[0-9]+$ ]] || fail "no pid recorded for $lane"

cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)"
if [[ -z "$cmdline" ]]; then
  # The daemon is already gone (a dead lane on the Workers tab, owner 2026-12-15): nothing to signal. The marker alone tells the watchdog (planned
  # restart, process gone) to start the lane again at its next tick.
  marker="$INSTANCES_DIR/$lane.restart"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$marker" || fail "could not write $marker"
  printf '{"ok":true,"lane":"%s","pid":%s,"marker":"%s","alreadyGone":true}\n' "$lane" "$pid" "$marker"
  exit 0
fi
[[ "$cmdline" == *"local-worker.sh $lane "* || "$cmdline" == *"local-worker.sh $lane" ]] || fail "pid $pid is not local-worker.sh $lane"

marker="$INSTANCES_DIR/$lane.restart"
date -u +%Y-%m-%dT%H:%M:%SZ > "$marker" || fail "could not write $marker"
kill -TERM "$pid" 2>/dev/null || { rm -f "$marker"; fail "could not signal pid $pid"; }
printf '{"ok":true,"lane":"%s","pid":%s,"marker":"%s"}\n' "$lane" "$pid" "$marker"
