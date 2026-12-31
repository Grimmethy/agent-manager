#!/usr/bin/env bash
# local-worker-critical-walk.test.sh -- FF-33: borrow_critical_from_project walks the critical list.
#
# Runs the REAL function (extracted from FUNC_SRC, default scripts/local-worker.sh) against stubs only:
# a stub critical-state.js and pool-projects.js, and a stub borrowed tick that records its project and
# stdin and exits with a code the test chose. Nothing reaches a model, queue or service.
#
# Run against a mutated copy:  FUNC_SRC=/path/to/copy.sh bash test/local-worker-critical-walk.test.sh

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FUNC_SRC="${FUNC_SRC:-$REPO_ROOT/scripts/local-worker.sh}"
FAKE="$(mktemp -d "${TMPDIR:-/tmp}/critical-walk-XXXXXX")"
trap 'rm -rf "$FAKE"' EXIT
export FAKE FAKE_CRIT="$FAKE/crit.json" FAKE_REG="$FAKE/registry.json" FAKE_CALLS="$FAKE/calls.log" FAKE_EXITDIR="$FAKE/exit"

mkdir -p "$FAKE/root/src" "$FAKE/root/scripts" "$FAKE/instances" "$FAKE/home/pipeline" "$FAKE/exit"
for l in p1 p2 x y; do mkdir -p "$FAKE/repos/$l/pipeline"; done
printf 'marker\n' > "$FAKE/stdin-marker"

cat > "$FAKE/root/src/critical-state.js" <<'EOF'
const fs = require("fs");
function readCriticalList() { return JSON.parse(fs.readFileSync(process.env.FAKE_CRIT, "utf8")); }
// FAKE_STATES: {"<slot id>": "workable" | "not-workable" | "unreadable" | "throw"}; a slot it does not name is workable
function criticalTaskIsWorkable(pipelineDir, slot) {
  const states = JSON.parse(process.env.FAKE_STATES || "{}");
  const reason = states[slot.id] || "workable";
  if (reason === "throw") throw new Error("read failed");
  return { workable: reason === "workable", reason };
}
module.exports = { readCriticalList, criticalTaskIsWorkable, readCritical: () => readCriticalList()[0] || null };
EOF

cat > "$FAKE/root/src/pool-projects.js" <<'EOF'
const fs = require("fs");
const registeredProjects = () => JSON.parse(fs.readFileSync(process.env.FAKE_REG, "utf8"));
module.exports = { registeredProjects };
if (require.main === module) {
  const [cmd, pipe] = process.argv.slice(2);
  if (cmd === "--env-args") {
    const hit = registeredProjects().find((p) => p.pipelineDir === pipe);
    if (hit && !hit.emptyEnv) console.log("FAKE_PROJECT=" + hit.label);
  }
}
EOF

cat > "$FAKE/root/scripts/local-worker.sh" <<'EOF'
#!/usr/bin/env bash
# stub borrowed tick: records the project and its stdin, exits with the code the test set
code=1
if [[ -f "$FAKE_EXITDIR/${FAKE_PROJECT:-none}" ]]; then code="$(cat "$FAKE_EXITDIR/${FAKE_PROJECT:-none}")"; fi
printf 'call %s stdin=%s\n' "${FAKE_PROJECT:-none}" "$(readlink /proc/self/fd/0)" >>"$FAKE_CALLS"
exit "$code"
EOF

cat > "$FAKE/registry.json" <<EOF
[
 {"label":"home","repoRoot":"$FAKE/home","pipelineDir":"$FAKE/home/pipeline"},
 {"label":"p1","repoRoot":"$FAKE/repos/p1","pipelineDir":"$FAKE/repos/p1/pipeline","emptyEnv":true},
 {"label":"p2","repoRoot":"$FAKE/repos/p2","pipelineDir":"$FAKE/repos/p2/pipeline"},
 {"label":"x","repoRoot":"$FAKE/repos/x","pipelineDir":"$FAKE/repos/x/pipeline"},
 {"label":"y","repoRoot":"$FAKE/repos/y","pipelineDir":"$FAKE/repos/y/pipeline"}
]
EOF

PASS=0
FAIL=0

reset() { rm -rf "$FAKE_EXITDIR"; mkdir -p "$FAKE_EXITDIR"; : > "$FAKE_CALLS"; }

# set_crit <label>... : the critical list, in this order, each item naming that label's repo
set_crit() {
  local items="" l
  for l in "$@"; do items+="${items:+,}{\"type\":\"task\",\"id\":\"T-$l\",\"project\":\"$FAKE/repos/$l\"}"; done
  printf '[%s]\n' "$items" > "$FAKE_CRIT"
}

# set_exit <label> <code> : the exit code the stub borrowed tick gives for that label
set_exit() { printf '%s\n' "$2" > "$FAKE_EXITDIR/$1"; }

count() { grep -c "^call $1 " "$FAKE_CALLS" || true; }

# run_fn : runs the real function (from FUNC_SRC) once; prints its return code as RC=<n>
run_fn() {
  (
    LOG_FILE="$FAKE/worker.log"; INSTANCE_ID=w1; PIPELINE_DIR="$FAKE/home/pipeline"; INSTANCES_DIR="$FAKE/instances"
    SCRIPT_DIR="$FAKE/root/scripts"; PACKAGE_SRC_DIR="$FAKE/root/src"
    CRITICAL_BORROW_TICKS=0
    did_work=false; TICK_HAD_INFRA_FAILURE=false
    source <(sed -n '/^borrow_critical_from_project() {/,/^}/p' "$FUNC_SRC")
    borrow_critical_from_project < "$FAKE/stdin-marker"
    echo "RC=$?"
  )
}

ret_of() { sed -n 's/^RC=//p' <<<"$1" | tail -n 1; }

expect() { # expect <desc> <expected> <actual>
  if [[ "$2" == "$3" ]]; then PASS=$((PASS + 1)); echo "ok: $1"
  else FAIL=$((FAIL + 1)); echo "FAIL: $1 -- expected [$2] got [$3]"; fi
}

# A: a project listed twice is tried once; the walk goes on past it to the next project
test_dedupe() {
  echo "== A: duplicate project is tried once, walk continues =="
  reset; set_crit x x y; set_exit x 1; set_exit y 10
  local out; out="$(run_fn)"
  expect "A: x tried once" 1 "$(count x)"
  expect "A: y tried once" 1 "$(count y)"
  expect "A: returns 0 when y claims work" 0 "$(ret_of "$out")"
}

# B: a project with empty env args is skipped; the walk continues to the next project
test_empty_env_continues() {
  echo "== B: empty env args -> continue to the next item =="
  reset; set_crit p1 p2; set_exit p2 10
  local out; out="$(run_fn)"
  expect "B: p1 never run" 0 "$(count p1)"
  expect "B: exactly one borrowed tick ran in total" 1 "$(wc -l < "$FAKE_CALLS" | tr -d ' ')"
  expect "B: p2 run once" 1 "$(count p2)"
  expect "B: returns 0" 0 "$(ret_of "$out")"
}

# C: rc 11 (infra failure) is not work; the walk goes on and the function returns 1 if nothing claims
test_rc11_not_work() {
  echo "== C: rc 11 is not work -> continue, return 1 =="
  reset; set_crit x y; set_exit x 11; set_exit y 1
  local out; out="$(run_fn)"
  expect "C: x run once" 1 "$(count x)"
  expect "C: y run once" 1 "$(count y)"
  expect "C: returns 1" 1 "$(ret_of "$out")"
}

# D: the borrowed tick gets /dev/null as stdin
test_stdin_devnull() {
  echo "== D: borrowed tick stdin is /dev/null =="
  reset; set_crit x; set_exit x 10
  local out; out="$(run_fn)"
  expect "D: x ran with stdin /dev/null" 1 "$(grep -c '^call x stdin=/dev/null$' "$FAKE_CALLS" || true)"
  expect "D: returns 0" 0 "$(ret_of "$out")"
}

# E: a project is visited only when one of its critical tasks can be started
test_only_workable() {
  echo "== E: blocked elsewhere -> no visit; one workable slot is enough =="
  reset; set_crit x y; set_exit x 10; set_exit y 10; : > "$FAKE/worker.log"
  local out; out="$(FAKE_STATES='{"T-x":"not-workable"}' run_fn)"
  expect "E: x is not visited" 0 "$(count x)"
  expect "E: y is visited" 1 "$(count y)"
  expect "E: a blocked task is not logged as a fault" 0 "$(grep -c unreadable "$FAKE/worker.log" || true)"
  reset; set_crit x; set_exit x 10
  out="$(FAKE_STATES='{"T-x":"not-workable"}' run_fn)"
  expect "E: returns 1 so the home tick runs" 1 "$(ret_of "$out")"
  reset; set_exit x 10
  printf '[{"type":"task","id":"T-x","project":"%s"},{"type":"task","id":"T-x2","project":"%s"}]\n' "$FAKE/repos/x" "$FAKE/repos/x" > "$FAKE_CRIT"
  out="$(FAKE_STATES='{"T-x":"not-workable"}' run_fn)"
  expect "E: the second slot of the same project is workable -> one visit" 1 "$(count x)"
}

# F: a record that cannot be read: one log line naming the project, no visit, home tick runs
test_unreadable() {
  echo "== F: unreadable -> one log line, no visit =="
  local s out
  for s in unreadable throw; do
    reset; set_crit x x; set_exit x 10; : > "$FAKE/worker.log"
    out="$(FAKE_STATES="{\"T-x\":\"$s\"}" run_fn)"
    expect "F: $s: x is not visited" 0 "$(count x)"
    expect "F: $s: returns 1" 1 "$(ret_of "$out")"
    expect "F: $s: exactly one line names the project" 1 "$(grep -c "not visiting $FAKE/repos/x/pipeline.*T-x is unreadable" "$FAKE/worker.log" || true)"
  done
}

test_dedupe
test_empty_env_continues
test_rc11_not_work
test_stdin_devnull
test_only_workable
test_unreadable
echo "PASS: $PASS  FAIL: $FAIL"
[[ "$FAIL" -eq 0 ]]
