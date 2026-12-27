#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

logger -t agent-manager-crash-recover-ssh "ignored_command=$(printf '%q' "${SSH_ORIGINAL_COMMAND:-}")" || true

unset SSH_ORIGINAL_COMMAND

cd "$REPO_ROOT"

exec /usr/bin/env node scripts/crash-recover.js
