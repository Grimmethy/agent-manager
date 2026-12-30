#!/usr/bin/env bash
# publish-node-code.sh -- runs publishFromSweep once for the active project and prints one result line on stdout.
# A wrapper only: it resolves the paths, makes one Node call, and exits. Exit 0 on skipped or published; non-zero on publish-error or any other action.
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODULE_PATH="${ROOT_DIR}/src/live-checkout-sync.js"
REPO_DIR="${AGENT_MANAGER_REPO_ROOT:-${ROOT_DIR}}"
PIPELINE_DIR="${AGENT_MANAGER_PIPELINE_DIR:-${AGENT_MANAGER_REPO_ROOT:-}}"
if [[ -z "$PIPELINE_DIR" ]]; then
  printf '[publish-node-code] ERROR: AGENT_MANAGER_PIPELINE_DIR (or AGENT_MANAGER_REPO_ROOT) is not set\n' >&2
  exit 64
fi

NODE_CODE='
const modPath = process.argv[1];
const repoDir = process.argv[2];
const pipelineDir = process.argv[3];
(async () => {
  let r;
  try {
    const mod = require(modPath);
    r = await mod.publishFromSweep(repoDir, pipelineDir);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).split("\n")[0];
    console.log("publish-error " + msg);
    process.exitCode = 1;
    return;
  }
  if (!r || typeof r.action !== "string") {
    console.log("publish-error unexpected result");
    process.exitCode = 1;
    return;
  }
  let line = r.action;
  if (r.action === "publish-error") line = "publish-error " + r.error;
  else if (r.reason) line = r.action + " " + r.reason;
  console.log(line);
  process.exitCode = (r.action === "skipped" || r.action === "publish") ? 0 : 1;
})();
'

OUT="$(node -e "$NODE_CODE" "$MODULE_PATH" "$REPO_DIR" "$PIPELINE_DIR")"
RC=$?
printf '%s\n' "$OUT"
exit $RC
