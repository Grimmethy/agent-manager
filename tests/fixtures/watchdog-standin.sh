#!/usr/bin/env bash
# Stand-in watchdog command for tests/watchdog-supervisor.test.js. It counts its runs in ${HOME}/watchdog-standin.count.
# Its first run exits 1 (an unexpected exit); later runs sleep in the foreground until signalled.
set -u
count_file="${HOME}/watchdog-standin.count"
runs=0
if [[ -f "$count_file" ]]; then runs="$(cat "$count_file")"; fi
runs=$(( runs + 1 ))
echo "$runs" > "$count_file"
if (( runs == 1 )); then
  exit 1
fi
exec sleep 2147483647
