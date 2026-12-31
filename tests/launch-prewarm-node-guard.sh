#!/usr/bin/env bash
# Regression test for the LOCAL_MODEL pre-warm block in scripts/launch.sh. With node absent from PATH the block must skip: no curl call, the 'node not on PATH' skip line printed, exit 0. With node present the curl call must still happen once and the pre-warm must report success. The block is extracted from the launch script and run with PATH holding only stub commands, so nothing reaches Ollama and the real /tmp file is never touched.
# Usage: bash tests/launch-prewarm-node-guard.sh   (LAUNCH_SH=path/to/launch.sh selects the script under test)
set -u

here="$(cd "$(dirname "$0")" && pwd)"
launch="${LAUNCH_SH:-$here/../scripts/launch.sh}"
BASH_BIN="$(command -v bash)"
failures=0

fail() { printf 'FAIL: %s\n' "$*" >&2; failures=$((failures + 1)); }

if [[ ! -f "$launch" ]]; then
  printf 'FAIL: no such file: %s\n' "$launch" >&2
  exit 2
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Extract the block: from its opening line through the first line that is exactly "  fi".
# The shared /tmp HTTP-code path is rewritten into the temp dir so the real file is never touched.
old_path=/tmp/agent-manager-prewarm-http-code
new_path="$tmp/http-code"
open_prefix='  if [[ -n "${LOCAL_MODEL:-}" ]]'
on=0
: > "$tmp/block.sh"
while IFS= read -r line; do
  if [[ "$on" == 0 && "$line" == "$open_prefix"* ]]; then on=1; fi
  if [[ "$on" == 1 ]]; then
    line="${line//"$old_path"/"$new_path"}"
    printf '%s\n' "$line" >> "$tmp/block.sh"
    [[ "$line" == "  fi" ]] && break
  fi
done < "$launch"
if [[ ! -s "$tmp/block.sh" ]]; then
  fail "LOCAL_MODEL pre-warm block not found in $launch"
  exit 2
fi

cat > "$tmp/runner.sh" <<'EOF'
LOCAL_MODEL=test-model
OLLAMA_URL=http://127.0.0.1:1
SCRIPT_DIR=/nonexistent
source "$1"
EOF

run_case() {  # $1 = case name, $2 = yes|no (node on PATH)
  local name="$1" with_node="$2"
  local bin="$tmp/bin-$name" log="$tmp/curl-$name.log" out="$tmp/out-$name.txt" rc
  local -a calls=()
  mkdir -p "$bin"
  for tool in cat date rm; do ln -s "$(command -v "$tool")" "$bin/$tool"; done
  cat > "$bin/curl" <<'EOS'
#!/bin/sh
printf '%s\n' "$*" >> "$CURL_LOG"
printf 200
EOS
  chmod +x "$bin/curl"
  if [[ "$with_node" == yes ]]; then
    { echo '#!/bin/sh'; echo 'echo {}'; } > "$bin/node"
    chmod +x "$bin/node"
  fi
  CURL_LOG="$log" PATH="$bin" "$BASH_BIN" "$tmp/runner.sh" "$tmp/block.sh" > "$out" 2>&1
  rc=$?
  [[ -f "$log" ]] && mapfile -t calls < "$log"
  if [[ "$with_node" == no ]]; then
    (( ${#calls[@]} == 0 )) || fail "$name: curl was invoked with node absent (args: ${calls[0]})"
    grep -q 'node not on PATH' "$out" || fail "$name: output lacks 'node not on PATH'"
    [[ -e "$new_path" ]] && fail "$name: HTTP-code file was written with node absent"
  else
    (( ${#calls[@]} == 1 )) || fail "$name: expected exactly one curl call with node present, got ${#calls[@]}"
    grep -q 'succeeded (HTTP 200' "$out" || fail "$name: pre-warm did not report success with node present"
    grep -q 'node not on PATH' "$out" && fail "$name: 'node not on PATH' printed although node is present"
  fi
  (( rc == 0 )) || fail "$name: block exited $rc, expected 0"
}

run_case absent no
run_case present yes

if (( failures == 0 )); then
  echo "PASS: launch-prewarm-node-guard"
  exit 0
fi
printf '%s failure(s)\n' "$failures" >&2
exit 1
