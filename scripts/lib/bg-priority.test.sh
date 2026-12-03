#!/usr/bin/env bash
# bg-priority.test.sh -- checks bg_priority_prefix output and that start_singleton_bg still launches with the prefix in place.
# Run: bash scripts/lib/bg-priority.test.sh   (exits 0 on success)

set -u

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/bg-priority.sh"
. "$here/start-singleton-bg.sh"

fail=0
check() {
  if [ "$1" = "$2" ]; then
    echo "ok: $3"
  else
    echo "FAIL: $3 (got '$1', want '$2')" >&2
    fail=1
  fi
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# 1. Both nice and ionice on PATH.
full="$(bg_priority_prefix)"
check "$full" "nice -n 19 ionice -c3" "both tools on PATH"

# 2. PATH with nice (and the tools start_singleton_bg needs) but no ionice.
for t in nice flock true; do
  ln -s "$(command -v "$t")" "$tmp/$t"
done
stripped="$(PATH="$tmp" bg_priority_prefix)"
check "$stripped" "nice -n 19" "PATH without ionice"

# 3. start_singleton_bg on a free throwaway lock and log, with true as the command.
work="$tmp/run"
mkdir "$work"
rc=0
PATH="$tmp" start_singleton_bg "$work/lock" "$work/log" true || rc=$?
check "$rc" "0" "start_singleton_bg exit status"

exit "$fail"
