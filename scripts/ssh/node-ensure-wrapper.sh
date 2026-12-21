#!/bin/bash
# Forced command for the wok key on grimm: whatever the client asked for is logged and ignored; only node-ensure runs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

logger -t agent-manager-node-ensure-ssh "ignored_command=$(printf '%q' "${SSH_ORIGINAL_COMMAND:-}")" || true

unset SSH_ORIGINAL_COMMAND

cd "$REPO_ROOT"

exec /bin/bash scripts/node-ensure.sh
