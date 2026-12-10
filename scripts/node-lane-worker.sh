#!/usr/bin/env bash
# node-lane-worker.sh <lane-id> -- runs ONE lane's worker on a node with that lane's own environment, the way scripts/launch.sh starts a lane on wok.
# It is what each am-node-worker-<lane> user unit runs (written by scripts/provision-node.sh; owner 2026-12-09: one permanent unit per escalation lane, so a node's
# lanes survive a reboot instead of being started by hand). The unit stays up while the lane is switched off: scripts/local-worker.sh claims nothing then, and a
# pin (src/pinned-lane.js) switches the lane on for one task.
#   1. the lane's environment: node src/lanes.js --env <lane-id> (OLLAMA_URL, LOCAL_MODEL, ...); a lane the registry does not list (no entry, or "enabled": false)
#      exits 78 (EX_CONFIG) with the reason, and the unit's RestartPreventExitStatus=78 keeps systemd from restarting it every few seconds;
#   2. the loaded-code sha for this lane (src/node-loaded-sha.js write <lane-id>), as launch.sh does; a failure there never stops the worker;
#   3. MODEL_URL defaulted as launch.sh does, then exec scripts/local-worker.sh <lane-id> under that environment.
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LANE="${1:-}"
[[ "$LANE" =~ ^worker-[a-z0-9]+$ ]] || { printf 'node-lane-worker: usage: node-lane-worker.sh <lane-id> (worker-<name>), got %s\n' "${LANE:-nothing}" >&2; exit 2; }
# stdout only: every line is one KEY=VALUE pair; the registry's own warnings go to stderr (the journal) and never become an env pair.
if ! lane_out="$(node "$SCRIPT_DIR/../src/lanes.js" --env "$LANE")" || [[ -z "$lane_out" ]]; then
  printf 'node-lane-worker: %s is not a lane of this node; set "enabled": true for it in the lanes registry (AGENT_MANAGER_LANES_PATH) and restart the unit\n' "$LANE" >&2
  exit 78
fi
mapfile -t lane_env <<< "$lane_out"
node "$SCRIPT_DIR/../src/node-loaded-sha.js" write "$LANE" || true
# scripts/orc-common.sh (sourced by local-worker.sh) exits 64 when MODEL_URL is empty; scripts/launch.sh gives it the same default before it starts a lane on wok.
# Under a systemd unit nothing else sets it (2026-12-09: the first units written for grimm would have exited 64 and restarted every 30 s).
export MODEL_URL="${MODEL_URL:-$SCRIPT_DIR/../model.example}"
exec env ${lane_env[@]+"${lane_env[@]}"} bash "$SCRIPT_DIR/local-worker.sh" "$LANE"
