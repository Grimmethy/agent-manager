#!/usr/bin/env bash
# ollama-proxy.sh -- start src/ollama-proxy.js (observe mode) in the background, the way scripts/launch.sh starts its services: a pid file and a log under
# ~/.local/state/agent-manager. NOT started by launch.sh yet: turning the proxy on is the owner's step (feature 'local-model-access-is-enforced-through-the-arbiter-not-just-documented').
#
# Settings (environment): AGENT_MANAGER_OLLAMA_PROXY_PORT (default 11436; check it is free with `ss -ltn` first), AGENT_MANAGER_OLLAMA_UPSTREAM (default http://127.0.0.1:11434),
# AGENT_MANAGER_OLLAMA_PROXY_MODE (observe, the default). Ollama's port and process are not touched.
set -euo pipefail
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="${HOME}/.local/state/agent-manager"
PID_DIR="${STATE_DIR}/pids"
LOG_DIR="${STATE_DIR}/logs"
mkdir -p "$PID_DIR" "$LOG_DIR"
pidfile="${PID_DIR}/ollama-proxy.pid"
if [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
  printf '[ollama-proxy] already running (pid %s) -- skipping.\n' "$(cat "$pidfile")"
  exit 0
fi
nohup node "${REPO_DIR}/src/ollama-proxy.js" > "${LOG_DIR}/ollama-proxy.log" 2>&1 &
echo $! > "$pidfile"
printf '[ollama-proxy] started (pid %s), logging to %s\n' "$!" "${LOG_DIR}/ollama-proxy.log"
