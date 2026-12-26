#!/usr/bin/env bash
# Regression test: a stale AGENT_MANAGER_APPLY_REPO_ROOT (names a deleted dir) must fail fast with exit 64,
# name the key in stderr, and leave queue/approved/ untouched. An existing dir must not trigger that message.
# Runs a COPY of apply-task.sh inside a fresh temp dir, so it can never touch the live env file or queues.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

mkdir -p "$TMP/scripts" "$TMP/repo/queue/approved" "$TMP/home"
cp "$HERE/apply-task.sh" "$TMP/scripts/apply-task.sh"
printf '{"id":"sample"}\n' > "$TMP/repo/queue/approved/sample.json"

write_env() {
  printf 'AGENT_MANAGER_REPO_ROOT=%s\nAGENT_MANAGER_APPLY_REPO_ROOT=%s\n' "$TMP/repo" "$1" > "$TMP/agent-manager.env"
}

# Case 1: stale apply root -> exit 64, named in stderr, queue untouched.
write_env "$TMP/gone"
err="$(HOME="$TMP/home" bash "$TMP/scripts/apply-task.sh" 2>&1 >/dev/null)"
rc=$?
if [[ "$rc" -eq 64 ]]; then echo "ok: stale root exits 64"; else echo "FAIL: stale root exit=$rc (want 64)"; fail=1; fi
if [[ "$err" == *AGENT_MANAGER_APPLY_REPO_ROOT* && "$err" == *"is not a directory"* ]]; then
  echo "ok: stderr names AGENT_MANAGER_APPLY_REPO_ROOT"
else
  echo "FAIL: stderr missing key/message: $err"; fail=1
fi
if [[ -f "$TMP/repo/queue/approved/sample.json" ]]; then echo "ok: approved task left in place"; else echo "FAIL: approved task moved"; fail=1; fi

# Case 2: existing apply root -> the stale-root message must NOT appear (later failures are unrelated).
write_env "$TMP/repo"
err2="$(HOME="$TMP/home" bash "$TMP/scripts/apply-task.sh" 2>&1 >/dev/null)" || true
if [[ "$err2" == *"is not a directory"* ]]; then echo "FAIL: existing dir wrongly flagged: $err2"; fail=1; else echo "ok: existing apply root not flagged"; fi

exit "$fail"
