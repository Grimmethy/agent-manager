#!/usr/bin/env bash
# node-ensure: runs on grimm (as the wok-to-grimm forced command, via scripts/ssh/node-ensure-wrapper.sh).
# Starts the intake, pull and worker processes that are missing, through scripts/launch.sh, which skips anything already running.
# It takes no arguments and only ever starts things.
set -u
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "[node-ensure] roles: intake pull worker -- launching whatever is missing"
bash "${SCRIPT_DIR}/launch.sh"
rc=$?
echo "[node-ensure] launch.sh exit ${rc}"
exit "$rc"
