#!/bin/sh
# Sources scripts/orc-common.sh as a worker would (in a fresh bash, with HOME, the pipeline dir and TMPDIR pointed at a temp dir so nothing real is touched)
# and captures its stderr. Exits 1 when stderr reports a 'readonly variable' error, 0 otherwise. Run: sh scripts/orc-common.test.sh
set -u

here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/orc-common-test.XXXXXX") || exit 1
trap 'rm -rf "$tmp"' EXIT
err="$tmp/stderr"

HOME="$tmp/home" \
AGENT_MANAGER_REPO_ROOT="$tmp/repo" \
AGENT_MANAGER_PIPELINE_DIR="$tmp/repo" \
MODEL_URL="http://127.0.0.1:9" \
TMPDIR="$tmp" \
bash -c '. "$1"' _ "$here/orc-common.sh" >/dev/null 2>"$err" || true

if grep -q 'readonly variable' "$err"; then
  echo "orc-common.test.sh: FAIL: sourcing orc-common.sh reported a readonly variable error:" >&2
  cat "$err" >&2
  exit 1
fi
echo "orc-common.test.sh: PASS (no readonly variable error from sourcing orc-common.sh as a worker)"
exit 0
