#!/usr/bin/env bash
# sweep-task-domains-dependson.test.sh -- fixture test for the dependsOn hold guard
# in scripts/sweep-task-domains.sh.
#
# Builds a temp package root: scripts/ holds a copy of the sweep script, src/ is a
# symlink to the real src/ (the sweep loads task-domains-registry.js from it), and
# projects.json points at a temp pipeline. Two blocked tasks are seeded:
#   held-1 -- dependsOn a missing id: must stay in queue/blocked/
#   free-1 -- no dependsOn, valid domain: must move to queue/pending/
# Never reads or writes the real repo's projects.json or queue.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

TMPROOT=""
CLEANED_UP=false

cleanup() {
  if "$CLEANED_UP"; then return; fi
  CLEANED_UP=true
  if [[ -n "$TMPROOT" && -d "$TMPROOT" ]]; then
    rm -rf "$TMPROOT"
  fi
}
trap cleanup EXIT

FAILURES=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1" >&2; FAILURES=$((FAILURES + 1)); }
assert_file() { if [[ -f "$1" ]]; then pass "$2"; else fail "$2 (missing: $1)"; fi; }
assert_no_file() { if [[ ! -f "$1" ]]; then pass "$2"; else fail "$2 (unexpected: $1)"; fi; }

TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/sweep-dependson-XXXXXX")"
PKG="$TMPROOT/pkg"
PIPE="$TMPROOT/pipeline"
mkdir -p "$PKG/scripts" "$PIPE/queue/blocked" "$PIPE/queue/pending" "$PIPE/queue/done"
cp "$REPO_ROOT/scripts/sweep-task-domains.sh" "$PKG/scripts/sweep-task-domains.sh"
ln -s "$REPO_ROOT/src" "$PKG/src"
printf '{}' > "$PIPE/task-domains.json"
printf '[{"label":"fixture","repoRoot":"%s/repo","pipelineDir":"%s","pool":false}]' "$TMPROOT" "$PIPE" > "$PKG/projects.json"

cat > "$PIPE/queue/blocked/held-1.json" <<'EOF'
{"id":"held-1","title":"Held task","status":"blocked","domain":"adhoc","blockedReason":"Unknown task domain: adhoc","dependsOn":["NOPE-MISSING"],"history":[]}
EOF

cat > "$PIPE/queue/blocked/free-1.json" <<'EOF'
{"id":"free-1","title":"Free task","status":"blocked","domain":"adhoc","blockedReason":"Unknown task domain: adhoc","history":[]}
EOF

SWEEP_LOG="$TMPROOT/sweep.log"
if ! bash "$PKG/scripts/sweep-task-domains.sh" > "$SWEEP_LOG" 2>&1; then
  echo "FAIL: sweep exited non-zero" >&2
  cat "$SWEEP_LOG" >&2
  exit 1
fi

assert_file "$PIPE/queue/blocked/held-1.json" "dependsOn-held task stays in queue/blocked/"
assert_no_file "$PIPE/queue/pending/held-1.json" "dependsOn-held task is not requeued"
assert_file "$PIPE/queue/pending/free-1.json" "task without dependsOn moves to queue/pending/"
assert_no_file "$PIPE/queue/blocked/free-1.json" "task without dependsOn leaves queue/blocked/"

if grep -q 'unresolved dependsOn NOPE-MISSING' "$SWEEP_LOG"; then
  pass "sweep logs the unresolved dependsOn id"
else
  fail "sweep logs the unresolved dependsOn id"
fi

if [[ "$FAILURES" -gt 0 ]]; then
  echo "$FAILURES assertion(s) failed" >&2
  exit 1
fi
echo "all assertions passed"
exit 0
