#!/usr/bin/env bash
# Shared registration steps for any project the pipeline should be able to target --
# factored out of provision-plugin-repo.sh (which builds a brand-new repo) so
# adopt-existing-project.sh (which points the pipeline at a repo that already exists,
# e.g. a third-party dependency we have contributor access to) registers through the
# exact same two places instead of a second, drifting copy. Both are real, both matter:
# projects.json is what _start_pipeline resolves pipelineDir/domainsPath from; Second
# Brain's link index is what the dashboard's visible Project-tab dropdown actually reads
# (/api/second-brain/projects) -- missing either one silently breaks a different part of
# the dashboard (this session already hit that gap once).
#
# Usage: scripts/register-project.sh [--pool] <name> <repo_dir> <pipeline_dir>
set -euo pipefail

POOL=""
POSARGS=()
for arg in "$@"; do
  case "$arg" in
    --pool) POOL=1 ;;
    --*) echo "usage: $0 [--pool] <name> <repo_dir> <pipeline_dir>" >&2; exit 1 ;;
    *) POSARGS+=("$arg") ;;
  esac
done
NAME="${POSARGS[0]:?usage: $0 [--pool] <name> <repo_dir> <pipeline_dir>}"
REPO_DIR="${POSARGS[1]:?usage: $0 [--pool] <name> <repo_dir> <pipeline_dir>}"
PIPELINE_DIR="${POSARGS[2]:?usage: $0 [--pool] <name> <repo_dir> <pipeline_dir>}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECTS_JSON="${AGENT_MANAGER_PROJECTS_JSON:-$PACKAGE_ROOT/projects.json}"
SECOND_BRAIN_DIR="${SECOND_BRAIN_DIR:-/media/wok/model-cache/SecondBrain}"

echo "[register-project] ensuring task-domains.json has every standard domain"
# If the file exists, merge missing standard domains (preserve existing entries).
# If it does not exist, write the full set from task-domains-registry.js.
DOMAINS_PATH="$PIPELINE_DIR/task-domains.json"
if [[ -f "$DOMAINS_PATH" ]]; then
  "$SCRIPT_DIR/ensure-task-domains.sh" "$PIPELINE_DIR"
else
  node -e '
    const { getStandardDomains } = require("'"$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"'/src/task-domains-registry.js");
    const fs = require("fs");
    const domains = getStandardDomains();
    fs.writeFileSync(process.argv[1], JSON.stringify(domains, null, 2) + "\n");
  ' "$DOMAINS_PATH"
  echo "[register-project] wrote $DOMAINS_PATH from task-domains-registry.js"
fi

echo "[register-project] registering in projects.json"
python3 - "$PROJECTS_JSON" "$REPO_DIR" "$PIPELINE_DIR" "$NAME" "$POOL" <<'PYEOF'
import json, sys, os

projects_json, repo_dir, pipeline_dir, name, pool_arg = sys.argv[1:6]
pool_flag = pool_arg == "1"
try:
    with open(projects_json) as f:
        entries = json.load(f)
except FileNotFoundError:
    entries = []
except json.JSONDecodeError as e:
    print(f"[register-project] refusing to rewrite malformed {projects_json}: {e}", file=sys.stderr)
    sys.exit(1)
if not isinstance(entries, list):
    print(f"[register-project] refusing to rewrite {projects_json}: top-level value is not a list", file=sys.stderr)
    sys.exit(1)

norm = os.path.normpath(repo_dir)
prior_pool = any(e.get("pool") is True for e in entries if os.path.normpath(e.get("repoRoot", "")) == norm)
entries = [e for e in entries if os.path.normpath(e.get("repoRoot", "")) != norm]
new_entry = {
    "repoRoot": repo_dir,
    "pipelineDir": pipeline_dir,
    "domainsPath": f"{pipeline_dir}/task-domains.json",
    "label": name,
}
if pool_flag or prior_pool:
    new_entry["pool"] = True
entries.insert(0, new_entry)

with open(projects_json, "w") as f:
    json.dump(entries, f, indent=2)
print(f"  registered {name} -> {projects_json}")
PYEOF

echo "[register-project] registering in Second Brain (this is what the Project tab dropdown actually reads)"
mkdir -p "$SECOND_BRAIN_DIR/Projects/GitHub"
NOTE_PATH="$SECOND_BRAIN_DIR/Projects/GitHub/$NAME.md"
if [[ ! -f "$NOTE_PATH" ]]; then
  printf '# %s\n\n**Repo path:** `%s`\n' "$NAME" "$REPO_DIR" > "$NOTE_PATH"
fi
LINKS_PATH="$SECOND_BRAIN_DIR/.agent-manager-project-links.json"
python3 - "$LINKS_PATH" "$NAME" "$REPO_DIR" <<'PYEOF'
import json, sys

links_path, name, repo_dir = sys.argv[1:4]
try:
    with open(links_path) as f:
        links = json.load(f)
except FileNotFoundError:
    links = {}
except json.JSONDecodeError as e:
    print(f"[register-project] refusing to rewrite malformed {links_path}: {e}", file=sys.stderr)
    sys.exit(1)
if not isinstance(links, dict):
    print(f"[register-project] refusing to rewrite {links_path}: top-level value is not an object", file=sys.stderr)
    sys.exit(1)

links[f"Projects/GitHub/{name}.md"] = repo_dir

with open(links_path, "w") as f:
    json.dump(links, f, indent=2)
print(f"  linked Projects/GitHub/{name}.md -> {repo_dir}")
PYEOF

# A repo with no codebase map gets one now (FF-22). It never fails the registration.
echo "[register-project] writing a codebase map if the repo has none"
if ! node "$SCRIPT_DIR/../src/wiki-index/codebase-map.js" "$REPO_DIR" --pipeline-dir "$PIPELINE_DIR"; then
  echo "[register-project] the map step failed (the reason is above). The repo stays registered and the Wiki links card lists it without a map." >&2
fi
