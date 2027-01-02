#!/usr/bin/env bash
# Provisions the pipeline directory of a NODE (multi-node plan, piece 7d): the machine that drafts tasks for wok. Run it on the node. It starts NOTHING (no worker,
# server or timer) and never writes a token (tokens live in files the owner creates, mode 600, see docs/agents/nodes.md).
#
# Usage: scripts/provision-node.sh <node-id> <pipeline-dir> <node-repo-dir> [unit-dir]
#   [unit-dir] is optional and defaults to $HOME/.config/systemd/user (the systemd user unit directory).
#
# --registry-only (no other argument): writes only the projects registry from AGENT_MANAGER_NODE_REPOS_DIR (see write_projects_registry), then exits.
#
# Creates (and keeps whatever already exists):
#   <pipeline-dir>/queue/{pending,adhoc,drafting,review,blocked,needs-clarification,done,node-outbox,node-sent}
#   <pipeline-dir>/task-domains.json  every standard domain (scripts/ensure-task-domains.sh: written when missing, missing domains added when present)
#   <pipeline-dir>/lanes.json         ONE lane, the cloud lane of lanes.example.json, DISABLED; an existing lanes.json is never overwritten
#   <pipeline-dir>/node.env           AGENT_MANAGER_NODE_ID, AGENT_MANAGER_PIPELINE_DIR, AGENT_MANAGER_REPO_ROOT, AGENT_MANAGER_DOMAINS_PATH, AGENT_MANAGER_LANES_PATH (rewritten identically; the commented AGENT_MANAGER_CLAIM_URL, AGENT_MANAGER_NODE_TOKEN_FILE and AGENT_MANAGER_NODE_REPOS_DIR lines are appended)
#   [unit-dir]/am-node-pull.service, am-node-send.path, am-node-send.service, am-node-retry.service, am-node-retry.path (written only, never enabled or started; an existing unit file is kept, never overwritten)
#   [unit-dir]/am-node-worker-<name>.service, one per cloud lane worker-<name> in <pipeline-dir>/lanes.json (escalation lanes, owner 2026-12-09): runs scripts/node-lane-worker.sh <lane id>; same rules
#     (written only, kept when present). Once enabled it keeps the lane's worker up across reboots; the worker claims nothing while the lane is switched off.
#     Both services run <node-repo-dir>/src/... with the absolute node binary found by `command -v node` and read <pipeline-dir>/node.env as an EnvironmentFile. The send service passes
#     --url ${AGENT_MANAGER_PACKAGE_URL} and --token-file ${AGENT_MANAGER_NODE_TOKEN_FILE} (systemd fills them from node.env once the operator uncomments them), --node-id <node-id> and --outbox <pipeline-dir>/queue/node-outbox.
# Exit 1 (nothing created) when node is not on PATH as an absolute path. Exit 2 (nothing created) for a missing argument, an extra one, the id 'wok', an id that is not lowercase letters, digits and dashes (1 to 31 characters, not
# starting with a dash, the rule of src/node-registry.js), or a directory that is not an absolute path of plain characters (node.env is sourced by shells). Exit 3 (everything already written) when the low-trust check
# (src/node-trust-check.js, run last) finds a secret the node user can read in $HOME or the environment, other than its own node.env and AGENT_MANAGER_NODE_TOKEN_FILE; the findings are printed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

refuse() { printf 'provision-node: %s\n' "$1" >&2; exit 2; }

# Writes the projects registry (AGENT_MANAGER_PROJECTS_REGISTRY_PATH, else projects.json in the package root) with one {"repoRoot": <abs path>} entry
# for each direct subdirectory of AGENT_MANAGER_NODE_REPOS_DIR whose .git is a directory. Existing entries are kept exactly as parsed; only checkouts
# not already listed are added. An unparseable registry exits 1 naming the file and writes nothing. The write goes through a temp file in the same
# directory followed by mv.
write_projects_registry() {
  local registry="${AGENT_MANAGER_PROJECTS_REGISTRY_PATH:-$PACKAGE_ROOT/projects.json}"
  local repos="${AGENT_MANAGER_NODE_REPOS_DIR:-}"
  if [[ -z "$repos" || ! -d "$repos" ]]; then
    printf 'provision-node: AGENT_MANAGER_NODE_REPOS_DIR is not a directory (%s); no registry entries added\n' "$repos" >&2
    return 0
  fi
  local reg_dir tmp rc=0
  reg_dir="$(dirname "$registry")"
  mkdir -p "$reg_dir"
  tmp="$(mktemp "$reg_dir/.projects.json.XXXXXX")"
  "$NODE_BIN" -e '
    const fs = require("fs"); const path = require("path");
    const [reg, repos, tmp] = process.argv.slice(1);
    let list = [];
    if (fs.existsSync(reg)) {
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(reg, "utf8")); } catch (e) { parsed = undefined; }
      if (!Array.isArray(parsed)) { process.stderr.write("provision-node: cannot parse " + reg + "; nothing was written\n"); process.exit(1); }
      list = parsed;
    }
    const known = new Set(list.filter((e) => e && typeof e.repoRoot === "string").map((e) => path.resolve(e.repoRoot)));
    let added = 0;
    for (const name of fs.readdirSync(repos).sort()) {
      const abs = path.resolve(repos, name);
      try { if (!fs.statSync(abs).isDirectory() || !fs.statSync(path.join(abs, ".git")).isDirectory()) continue; } catch (e) { continue; }
      if (known.has(abs)) continue;
      list.push({ repoRoot: abs }); known.add(abs); added++;
    }
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n");
    process.stdout.write(added + " checkout(s) added to " + reg + "\n");
  ' "$registry" "$repos" "$tmp" || rc=$?
  if [[ $rc -ne 0 ]]; then rm -f "$tmp"; return "$rc"; fi
  chmod 644 "$tmp"
  if ! mv -f "$tmp" "$registry"; then rm -f "$tmp"; printf 'provision-node: could not move the registry into place: %s\n' "$registry" >&2; return 1; fi
}

if [[ "${1:-}" == "--registry-only" ]]; then
  [[ $# -eq 1 ]] || refuse "--registry-only takes no other argument"
  NODE_BIN="$(command -v node || true)"
  [[ -n "$NODE_BIN" ]] || { printf 'provision-node: node is not on PATH; install node first\n' >&2; exit 1; }
  case "$NODE_BIN" in /*) ;; *) printf 'provision-node: node path is not absolute: %s\n' "$NODE_BIN" >&2; exit 1 ;; esac
  write_projects_registry
  exit $?
fi

[[ $# -ge 3 && $# -le 4 ]] || refuse "usage: scripts/provision-node.sh <node-id> <pipeline-dir> <node-repo-dir> [unit-dir]"
NODE_ID="$1"; PIPELINE_DIR="$2"; REPO_DIR="$3"; UNIT_DIR="${4:-$HOME/.config/systemd/user}"
[[ "$NODE_ID" != "wok" ]] || refuse "the node id 'wok' is the ledger owner, not a node"
[[ "$NODE_ID" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || refuse "the node id must be lowercase letters, digits and dashes (1 to 31 characters, not starting with a dash)"
for dir in "$PIPELINE_DIR" "$REPO_DIR" "$UNIT_DIR"; do
  [[ "$dir" =~ ^/[A-Za-z0-9._/@+:-]*$ ]] || refuse "a directory must be an absolute path of letters, digits and . _ / @ + : - only: $dir"
done

# The unit files run the absolute node binary, so resolve it before any write. A missing node is an environment failure (exit 1), not a usage refusal (exit 2).
NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || { printf 'provision-node: node is not on PATH; install node first\n' >&2; exit 1; }
case "$NODE_BIN" in /*) ;; *) printf 'provision-node: node path is not absolute: %s\n' "$NODE_BIN" >&2; exit 1 ;; esac

# ---------------------------------------------------------------------------
# ornith:35b memory constants (measured 2026-10-27, see docs/agents/lanes.md)
# Weights (on disk): 21.2 GB, Loaded VRAM (num_ctx 49152): 22.1 GB
# Per-context cost: ~0.9 GB, Two-context estimate: ~23.0 GB
# ---------------------------------------------------------------------------
ORNITH_35B_WEIGHTS_MIB=21708
ORNITH_35B_CTX_MIB=922
ORNITH_35B_HEADROOM_MIB=1024

# Detect total GPU VRAM in MiB from nvidia-smi or rocm-smi.
# nvidia-smi --query-gpu=memory.total returns MiB directly.
# rocm-smi --showmeminfo vram returns bytes; we convert to MiB (divide by 1024).
gpu_total_mib() {
  if command -v nvidia-smi >/dev/null 2>&1; then
    local total
    total="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | tr -d ' ' || true)"
    if [[ -n "$total" && "$total" =~ ^[0-9]+$ ]]; then
      printf '%s\n' "$total"
      return 0
    fi
  fi
  if command -v rocm-smi >/dev/null 2>&1; then
    local bytes total_mib
    bytes="$(rocm-smi --showmeminfo vram 2>/dev/null | grep 'vram total' | awk '{print $4}' || true)"
    if [[ -n "$bytes" && "$bytes" =~ ^[0-9]+$ ]]; then
      total_mib=$(( bytes / 1024 / 1024 ))
      if [[ "$total_mib" -gt 0 ]]; then
        printf '%s\n' "$total_mib"
        return 0
      fi
    fi
  fi
  return 1
}

# Choose lanes based on total GPU VRAM in MiB.
# Returns a JSON array of lane identifiers:
#   - Two ornith:35b lanes (drafter + reviewer) when total >= weights + 2*ctx + headroom (~24 GB)
#   - One ornith drafter when total >= weights + ctx + headroom (~23 GB)
#   - One Haiku cloud lane otherwise
choose_lanes_json() {
  local total="$1"
  local two_context_threshold=$(( ORNITH_35B_WEIGHTS_MIB + 2 * ORNITH_35B_CTX_MIB + ORNITH_35B_HEADROOM_MIB ))
  local one_context_threshold=$(( ORNITH_35B_WEIGHTS_MIB + ORNITH_35B_CTX_MIB + ORNITH_35B_HEADROOM_MIB ))
  if [[ "$total" -ge "$two_context_threshold" ]]; then
    printf '[\n  "ornith:35b-drafter",\n  "ornith:35b-reviewer"\n]\n'
  elif [[ "$total" -ge "$one_context_threshold" ]]; then
    printf '[\n  "ornith:35b-drafter"\n]\n'
  else
    printf '[\n  "haiku-cloud"\n]\n'
  fi
}

# Wait for the first heartbeat from the node, with a timeout.
# Uses a single timeout command (no sleep loops, no repeating timers).
wait_for_heartbeat() {
  local node_id="$1"
  local timeout_sec="$2"
  local heartbeat_script="$3"
  
  if timeout "$timeout_sec" bash -c "$heartbeat_script" 2>/dev/null; then
    return 0
  else
    printf 'provision-node: node %s did not send a heartbeat within %d seconds\n' "$node_id" "$timeout_sec" >&2
    return 1
  fi
}

NODE_QUEUES=(pending adhoc drafting review blocked needs-clarification done node-outbox node-sent)
for q in "${NODE_QUEUES[@]}"; do
  if [[ -d "$PIPELINE_DIR/queue/$q" ]]; then printf 'kept    %s\n' "$PIPELINE_DIR/queue/$q"; else mkdir -p "$PIPELINE_DIR/queue/$q"; printf 'created %s\n' "$PIPELINE_DIR/queue/$q"; fi
done

"$SCRIPT_DIR/ensure-task-domains.sh" "$PIPELINE_DIR"

LANES="$PIPELINE_DIR/lanes.json"
if [[ -e "$LANES" ]]; then
  printf 'kept    %s\n' "$LANES"
else
  node -e '
    const fs = require("fs");
    const lanes = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).filter((l) => l.provider === "cloud").slice(0, 1).map((l) => ({ ...l, enabled: false }));
    if (lanes.length !== 1) { process.stderr.write("provision-node: lanes.example.json has no cloud lane\n"); process.exit(1); }
    fs.writeFileSync(process.argv[2], JSON.stringify(lanes, null, 2) + "\n");
  ' "$PACKAGE_ROOT/lanes.example.json" "$LANES"
  printf 'created %s (the cloud lane, disabled)\n' "$LANES"
fi

# The three units are written, never enabled or started, and an existing unit file is never overwritten (it may be a working hand-written unit).
# Both services run from the node repo (the clone), with the absolute node binary and the pipeline's node.env as an EnvironmentFile.
mkdir -p "$UNIT_DIR"

# Writes the unit read from stdin only when the path is absent; an existing file (or symlink/directory at the path) is kept, never overwritten.
write_unit_if_absent() {
  local path="$1"
  if [[ -e "$path" ]]; then printf 'kept    %s\n' "$path"; return 0; fi
  cat > "$path"
  printf 'wrote   %s\n' "$path"
}

write_unit_if_absent "$UNIT_DIR/am-node-pull.service" <<EOF
[Unit]
Description=Agent Manager node pull (asks wok for work when a worker is free)

[Service]
WorkingDirectory=$REPO_DIR
EnvironmentFile=$PIPELINE_DIR/node.env
ExecStartPre=-$NODE_BIN $REPO_DIR/src/node-loaded-sha.js write am-node-pull
ExecStart=$NODE_BIN $REPO_DIR/src/node-pull.js --daemon
Nice=19
IOSchedulingClass=idle
CPUSchedulingPolicy=idle
Restart=on-failure

[Install]
WantedBy=default.target
EOF

write_unit_if_absent "$UNIT_DIR/am-node-send.path" <<EOF
[Unit]
Description=Agent Manager node send trigger (watches queue/node-outbox)

[Path]
PathChanged=$PIPELINE_DIR/queue/node-outbox
Unit=am-node-send.service

[Install]
WantedBy=default.target
EOF

# systemd expands ${VAR} in ExecStart from the EnvironmentFile, so --url and --token-file come from node.env (the operator uncomments them there).
write_unit_if_absent "$UNIT_DIR/am-node-send.service" <<EOF
[Unit]
Description=Agent Manager node send (ships queue/node-outbox to wok)

[Service]
Type=oneshot
WorkingDirectory=$REPO_DIR
EnvironmentFile=$PIPELINE_DIR/node.env
ExecStart=$NODE_BIN $REPO_DIR/src/node-package-send.js --url \${AGENT_MANAGER_PACKAGE_URL} --token-file \${AGENT_MANAGER_NODE_TOKEN_FILE} --node-id $NODE_ID --outbox $PIPELINE_DIR/queue/node-outbox
Nice=19
IOSchedulingClass=idle
CPUSchedulingPolicy=idle
EOF

# The retry pair (src/reject-retry-check.js: moves review-rejected blocked records back to queue/pending, capped) is written like the others and never enabled or started.
write_unit_if_absent "$UNIT_DIR/am-node-retry.service" <<EOF
[Unit]
Description=Agent Manager node reject-retry sweep (requeues review-rejected blocked records)

[Service]
Type=oneshot
WorkingDirectory=$REPO_DIR
EnvironmentFile=$PIPELINE_DIR/node.env
ExecStart=$NODE_BIN $REPO_DIR/src/reject-retry-check.js
Nice=19
IOSchedulingClass=idle
CPUSchedulingPolicy=idle
EOF

write_unit_if_absent "$UNIT_DIR/am-node-retry.path" <<EOF
[Unit]
Description=Agent Manager node reject-retry trigger (watches queue/blocked)

[Path]
PathChanged=$PIPELINE_DIR/queue/blocked
Unit=am-node-retry.service

[Install]
WantedBy=default.target
EOF

# One worker unit per cloud lane (escalation lanes, owner 2026-12-09). The lane ids are read from the node's lanes.json as written or kept above (disabled entries too:
# the unit exits 78 with the reason until the entry is enabled, and RestartPreventExitStatus=78 stops a restart loop).
mapfile -t CLOUD_LANES < <("$NODE_BIN" -e '
  const lanes = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const l of Array.isArray(lanes) ? lanes : []) {
    if (!l || l.provider !== "cloud") continue;
    const id = l.id === undefined ? `worker-${l.gpu}` : String(l.id).trim().toLowerCase();
    if (/^worker-[a-z0-9]+$/.test(id)) console.log(id);
  }
' "$LANES")
for lane_id in ${CLOUD_LANES[@]+"${CLOUD_LANES[@]}"}; do
  write_unit_if_absent "$UNIT_DIR/am-node-${lane_id}.service" <<EOF
[Unit]
Description=Agent Manager node lane worker ${lane_id} (claims only while the lane is switched on)

[Service]
WorkingDirectory=$REPO_DIR
EnvironmentFile=$PIPELINE_DIR/node.env
ExecStart=/bin/bash $REPO_DIR/scripts/node-lane-worker.sh ${lane_id}
Nice=10
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
EOF
done

printf 'AGENT_MANAGER_NODE_ID=%s\nAGENT_MANAGER_PIPELINE_DIR=%s\nAGENT_MANAGER_REPO_ROOT=%s\nAGENT_MANAGER_DOMAINS_PATH=%s\nAGENT_MANAGER_LANES_PATH=%s\n' \
  "$NODE_ID" "$PIPELINE_DIR" "$REPO_DIR" "$PIPELINE_DIR/task-domains.json" "$LANES" > "$PIPELINE_DIR/node.env"
printf '# AGENT_MANAGER_CLAIM_URL=\n# AGENT_MANAGER_NODE_TOKEN_FILE=\n# AGENT_MANAGER_NODE_REPOS_DIR=\n# AGENT_MANAGER_PACKAGE_URL=\n' >> "$PIPELINE_DIR/node.env"
printf 'wrote   %s\n' "$PIPELINE_DIR/node.env"

[[ -d "$REPO_DIR" ]] || printf 'note: %s does not exist yet (the node repo is cloned separately)\n' "$REPO_DIR"

setup_mirror() {
  local mirror="${AGENT_MANAGER_MIRROR_DIR:-$REPO_DIR.mirror.git}"
  command -v git >/dev/null 2>&1 || { printf 'provision-node: git is not on PATH (mirror setup)\n' >&2; exit 1; }
  # Source: the node repo's origin, else AGENT_MANAGER_NODE_MIRROR_SOURCE (bundle-imported clones have no origin).
  local source=""
  source="$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)"
  [[ -n "$source" ]] || source="${AGENT_MANAGER_NODE_MIRROR_SOURCE:-}"
  if [[ -d "$mirror" ]]; then
    git -C "$mirror" remote update --prune >/dev/null || { printf 'provision-node: could not sync the mirror %s\n' "$mirror" >&2; exit 1; }
    printf 'synced  %s\n' "$mirror"
  else
    [[ -n "$source" ]] || { printf 'provision-node: no origin in %s and AGENT_MANAGER_NODE_MIRROR_SOURCE is not set; no mirror was created\n' "$REPO_DIR" >&2; exit 1; }
    git clone --mirror -q "$source" "$mirror" || { printf 'provision-node: git clone --mirror failed from %s\n' "$source" >&2; rm -rf "$mirror"; exit 1; }
    printf 'created %s (mirror of %s)\n' "$mirror" "$source"
  fi
  MIRROR_DIR="$mirror"
  printf 'AGENT_MANAGER_NODE_MIRROR=%s\n' "$mirror" >> "$PIPELINE_DIR/node.env"
  printf 'after each bundle import run: git -C <clone-dir> push origin master\n'
}

print_sudo_commands() {
  local user="${AGENT_MANAGER_NODE_USER:-<node-user>}"
  printf 'sudo commands for the restricted node user (printed only, run them yourself; take the user, groups and permissions from D16):\n'
  printf '  sudo useradd --system --no-create-home --shell /usr/sbin/nologin %s\n' "$user"
  printf '  sudo chown -R %s %s\n' "$user" "$MIRROR_DIR"
  printf '  sudo chmod -R u+rwX,go-rwx %s\n' "$MIRROR_DIR"
}

setup_mirror
print_sudo_commands

# Low-trust node (FF-8): the node user must hold no secret beyond its own node token. The check walks $HOME and judges this environment; it fails loudly.
TRUST_ARGS=(--home "$HOME" --own "$PIPELINE_DIR/node.env")
[[ -z "${AGENT_MANAGER_NODE_TOKEN_FILE:-}" ]] || TRUST_ARGS+=(--own "$AGENT_MANAGER_NODE_TOKEN_FILE")
if ! TRUST_OUT="$("$NODE_BIN" "$PACKAGE_ROOT/src/node-trust-check.js" "${TRUST_ARGS[@]}")"; then
  printf '%s\n' "$TRUST_OUT" >&2
  printf 'provision-node: FAILED the low-trust check: the node user can read the secrets above. Run the node as its own user with no secrets beyond its node token.\n' >&2
  exit 3
fi
printf '%s\n' "$TRUST_OUT"

# Register the node with the chosen lanes, then wait for the first heartbeat.
# The heartbeat wait uses a single timeout command (no sleep loops).
register_node() {
  local lanes_json
  lanes_json="$(choose_lanes_json "$(gpu_total_mib || echo 0)")"
  
  local hourly_price="${AGENT_MANAGER_NODE_HOURLY_PRICE:-}"
  if [[ -z "$hourly_price" ]]; then
    hourly_price="null"
  fi
  
  local start_timeout="${AGENT_MANAGER_NODE_START_TIMEOUT_SEC:-300}"
  
  # Write lanes JSON to a temp file to avoid quoting issues
  local lanes_file
  lanes_file="$(mktemp)"
  printf '%s\n' "$lanes_json" > "$lanes_file"
  
  # Use Node.js directly to call registerNode (CLI may not support --lanes flag)
  local register_out
  register_out="$(node -e "
    const fs = require('fs');
    const { registerNode } = require('$PACKAGE_ROOT/src/node-registry.js');
    const lanes = JSON.parse(fs.readFileSync('$lanes_file', 'utf8'));
    const hourlyPrice = $hourly_price;
    const startTimeout = $start_timeout;
    const { record, token } = registerNode({
      id: '$NODE_ID',
      lanes: lanes,
      hourlyPrice: hourlyPrice,
      startTimeout: startTimeout
    }, process.env);
    console.log(JSON.stringify({ record, token }));
  " 2>&1)" || {
    printf 'provision-node: failed to register node: %s\n' "$register_out" >&2
    rm -f "$lanes_file"
    return 1
  }
  
  rm -f "$lanes_file"
  
  printf 'registered %s\n' "$NODE_ID"
  
  # Extract token from the JSON output (only print if new)
  local token
  token="$(echo "$register_out" | node -e 'let d=""; process.stdin.on("data",(c)=>d+=c); process.stdin.on("end",()=>{const j=JSON.parse(d); if(j.token) console.log(j.token)})')"
  
  if [[ -n "$token" ]]; then
    printf 'token %s\n' "$token"
    printf 'AGENT_MANAGER_NODE_TOKEN_FILE=%s/%s.token\n' "$PIPELINE_DIR" "$NODE_ID" >> "$PIPELINE_DIR/node.env"
  fi
  
  # Wait for first heartbeat (skip if SKIP_HEARTBEAT_WAIT is set, e.g. for testing)
  if [[ "${SKIP_HEARTBEAT_WAIT:-}" != "1" ]]; then
    local heartbeat_script="${NODE_HEARTBEAT_SCRIPT:-node $REPO_DIR/src/node-heartbeat.js --require-reply --node-id $NODE_ID --pipeline-dir $PIPELINE_DIR}"
    if ! wait_for_heartbeat "$NODE_ID" "$start_timeout" "$heartbeat_script"; then
      return 1
    fi
    printf 'heartbeat received from %s\n' "$NODE_ID"
  fi
}

register_node || exit 1

printf 'Nothing was started: the units were written but not enabled or started, and no worker, server or timer runs. Source node.env and start the node workers yourself.\n'
