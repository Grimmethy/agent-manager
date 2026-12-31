#!/usr/bin/env bash
# test-background-chain.sh -- runs scripts/lib/background-chain.sh with stand-in programs.
# Everything is created inside a mktemp -d directory. No network, no model.

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="$HERE/../lib/background-chain.sh"
TMP="$(mktemp -d)" || exit 1
trap 'rm -rf "$TMP"' EXIT
fails=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

if [ ! -f "$LIB" ]; then
  fail "chain library not found at $LIB"
  exit 1
fi

export LOG="$TMP/events.log"
PROGS="$TMP/progs"
RUN="$TMP/run"
FIFO="$RUN/chain.fifo"
STATE="$RUN/background-chain.state"
mkdir -p "$PROGS" "$RUN"
: > "$LOG"

write_prog() {
  cat > "$PROGS/$1"
  chmod +x "$PROGS/$1"
}

# lane: starts, beats, exits.
write_prog lane <<'EOF'
#!/usr/bin/env bash
echo "start lane" >> "$LOG"
echo "beat lane" >> "$LOG"
echo "beat lane" >&3
echo "end lane" >> "$LOG"
EOF

# bgA: starts, beats, exits.
write_prog bgA <<'EOF'
#!/usr/bin/env bash
echo "start bgA" >> "$LOG"
echo "beat bgA" >> "$LOG"
echo "beat bgA" >&3
echo "end bgA" >> "$LOG"
EOF

# bgB: starts and exits without any beat.
write_prog bgB <<'EOF'
#!/usr/bin/env bash
echo "start bgB" >> "$LOG"
echo "end bgB" >> "$LOG"
EOF

# tick: the stand-in that reports idle on the FIFO for bgC.
write_prog tick <<'EOF'
#!/usr/bin/env bash
echo "tick $1" >> "$LOG"
echo "idle $1" >&3
EOF

# bgC: starts, reports idle through tick, exits.
write_prog bgC <<'EOF'
#!/usr/bin/env bash
echo "start bgC" >> "$LOG"
"$(dirname "$0")/tick" bgC
echo "end bgC" >> "$LOG"
EOF

timeout 60 bash -c '. "$0"; background_chain_start "$@"' "$LIB" "$FIFO" "$PROGS/lane" "$PROGS/bgA" "$PROGS/bgB" "$PROGS/bgC" > "$TMP/driver.out" 2>&1
rc=$?
if [ "$rc" -eq 0 ]; then
  pass "chain returned 0 within 60s"
else
  fail "chain returned rc=$rc (124 means timed out)"
  cat "$TMP/driver.out"
fi

# line_of TEXT -- line number of the first log line equal to TEXT, or empty.
line_of() {
  grep -nxF "$1" "$LOG" | head -n 1 | cut -d: -f1
}

first=$(grep -m1 '^start ' "$LOG")
if [ "$first" = "start lane" ]; then
  pass "lane stand-in starts before any background stand-in"
else
  fail "first start was: $first"
fi

beat_a=$(line_of "beat bgA")
start_b=$(line_of "start bgB")
if [ -n "$beat_a" ] && [ -n "$start_b" ] && [ "$beat_a" -lt "$start_b" ]; then
  pass "second stand-in bgB starts only after bgA wrote its beat"
else
  fail "bgB start ($start_b) not after bgA beat ($beat_a)"
fi

if grep -q '^silent bgB status=0$' "$STATE" 2>/dev/null; then
  pass "silent exit of bgB is recorded in background-chain.state"
else
  fail "no silent bgB record in $STATE"
fi

if [ -n "$(line_of 'start bgC')" ]; then
  pass "next stand-in bgC still starts after the silent bgB"
else
  fail "bgC never started"
fi

all_ok=1
for n in lane bgA bgB bgC; do
  if ! grep -qxF "start $n" "$LOG" || ! grep -qxF "end $n" "$LOG"; then
    all_ok=0
    fail "stand-in $n did not start and end"
  fi
done
if [ "$all_ok" = 1 ]; then
  pass "every stand-in started and completed"
fi

if [ ! -e "$FIFO" ]; then
  pass "FIFO removed once the list is empty"
else
  fail "FIFO still exists: $FIFO"
fi

if [ "$fails" -eq 0 ]; then
  echo "all checks passed"
  exit 0
fi
echo "$fails check(s) failed"
exit 1
