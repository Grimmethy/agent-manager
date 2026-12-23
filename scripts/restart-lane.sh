#!/usr/bin/env bash
# restart-lane.sh <lane id>   (HUB1316, 2026-12-08; reviewer names 2026-12-22)
#
# A planned restart of ONE worker lane or ONE reviewer daemon, so merged code goes live without anyone running `kill` in a shell:
#   1. finds the daemon pid (heartbeat daemonPid, else pid, else its pidfile) and checks that pid really is
#      `local-worker.sh <lane id>` (worker-<id>) or `review-runner.sh <name>` (reviewer, reviewer-<id>) via /proc/<pid>/cmdline;
#      anything else is refused and nothing is signalled,
#   2. (worker lanes only) writes the restart marker instances/<lane>.restart (the lane's SIGTERM trap then writes status 'restarting'),
#   3. sends SIGTERM to that one pid. A worker lane finishes its exit; the watchdog (src/dead-process-check.js) sees the marker and starts
#      the lane again at its next tick. A reviewer exits after its current review; scripts/lib/dead-process-loop.sh starts it again.
#      No timer and no kill by name.
# Prints one JSON line: {"ok":true,...} or {"ok":false,"error":...} (exit 1).
# Used by the dashboard route POST /api/instances/<lane>/restart.
set -u
lane="${1:-}"
fail() { printf '{"ok":false,"lane":"%s","error":"%s"}\n' "$lane" "$1"; exit 1; }
if [[ "$lane" =~ ^worker-[A-Za-z0-9._-]+$ ]]; then
  kind=worker; script=local-worker.sh
elif [[ "$lane" =~ ^reviewer(-[A-Za-z0-9._-]+)?$ ]]; then
  kind=reviewer; script=review-runner.sh
else
  fail "usage: restart-lane.sh worker-<id> | reviewer | reviewer-<id>"
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
PIPELINE_DIR="${AGENT_MANAGER_PIPELINE_DIR:-${AGENT_MANAGER_REPO_ROOT:-$HERE/..}}"
INSTANCES_DIR="${AGENT_MANAGER_INSTANCES_DIR:-$PIPELINE_DIR/instances}"
PID_DIR="${AGENT_MANAGER_PID_DIR:-$HOME/.local/state/agent-manager/pids}"
marker="$INSTANCES_DIR/$lane.restart"

pid="$(node -e 'try { const h = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(h.daemonPid || h.pid || "")); } catch (e) {}' "$INSTANCES_DIR/$lane.json" 2>/dev/null)"
[[ -n "$pid" ]] || pid="$(cat "$PID_DIR/$lane.pid" 2>/dev/null)"
[[ "$pid" =~ ^[0-9]+$ ]] || fail "no pid recorded for $lane"

cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)"
if [[ -z "$cmdline" ]]; then
  if [[ "$kind" == reviewer ]]; then
    # The reviewer is already gone: nothing to signal, and no marker (the dead-process loop starts it again).
    printf '{"ok":true,"lane":"%s","pid":%s,"alreadyGone":true,"after":"the dead-process loop starts it again"}\n' "$lane" "$pid"
    exit 0
  fi
  # The daemon is already gone (a dead lane on the Workers tab, owner 2026-12-15): nothing to signal. The marker alone tells the watchdog (planned
  # restart, process gone) to start the lane again at its next tick.
  date -u +%Y-%m-%dT%H:%M:%SZ > "$marker" || fail "could not write $marker"
  printf '{"ok":true,"lane":"%s","pid":%s,"marker":"%s","alreadyGone":true}\n' "$lane" "$pid" "$marker"
  exit 0
fi
[[ "$cmdline" == *"$script $lane "* || "$cmdline" == *"$script $lane" ]] || fail "pid $pid is not $script $lane"

if [[ "$kind" == worker ]]; then
  date -u +%Y-%m-%dT%H:%M:%SZ > "$marker" || fail "could not write $marker"
fi
kill -TERM "$pid" 2>/dev/null || { [[ "$kind" == worker ]] && rm -f "$marker"; fail "could not signal pid $pid"; }
if [[ "$kind" == reviewer ]]; then
  printf '{"ok":true,"lane":"%s","pid":%s,"after":"its current review"}\n' "$lane" "$pid"
else
  printf '{"ok":true,"lane":"%s","pid":%s,"marker":"%s"}\n' "$lane" "$pid" "$marker"
fi
