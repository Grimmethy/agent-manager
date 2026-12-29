#!/usr/bin/env bash
# test-background-chain.sh -- runs scripts/lib/background-chain.sh with stand-in programs.
# Works only inside a mktemp -d directory. No network, no Ollama, no model.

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

export TMP LIB
export LOG="$TMP/events.log"
FIFO="$TMP/run/chain.fifo"
export FIFO
mkdir -p "$TMP/run"
: > "$LOG"

make_beat() {
  cat > "$TMP/$1" <<EOF
#!/usr/bin/env bash
echo "start $1" >> "\$LOG"
echo "beat $1" >> "\$LOG"
echo "beat $1" >&3
echo "end $1" >> "\$LOG"
EOF
  chmod +x "$TMP/$1"
}
make_beat lane
make_beat bgA

cat > "$TMP/bgB" <<'EOF'
#!/usr/bin/env bash
echo "start bgB" >> "$LOG"
echo "end bgB" >> "$LOG"
EOF
chmod +x "$TMP/bgB"

cat > "$TMP/tick" <<'EOF'
#!/usr/bin/env bash
echo "idle $1" >&3
EOF
chmod +x "$TMP/tick"

cat > "$TMP/bgC" <<'EOF'
#!/usr/bin/env bash
echo "start bgC" >> "$LOG"
"$(dirname "$0")/tick" bgC
echo "end bgC" >> "$LOG"
EOF
chmod +x "$TMP/bgC"

cat > "$TMP/driver.sh" <<'EOF'
#!/usr/bin/env bash
. "$LIB"
background_chain_start "$FIFO" "$TMP/lane" "$TMP/bgA" "$TMP/bgB" "$TMP/bgC"
EOF

timeout 60 bash "$TMP/driver.sh" > "$TMP/driver.out" 2>&1
rc=$?
if [ "$rc" -eq 0 ]; then
  pass "chain returned 0 within 60s"
else
  fail "chain returned rc=$rc (124 means timed out)"
fi

first=$(grep -m1 '^start ' "$LOG")
if [ "$first" = "start lane" ]; then
  pass "lane stand-in starts before any background stand-in"
else
  fail "first start was: $first"
fi

beat_n=$(grep -n '^beat bgA$' "$LOG" | head -1 | cut -d: -f1)
start_b=$(grep -n '^start bgB$' "$LOG" | head -1 | cut -d: -f1)
if [ -n "$beat_n" ] && [ -n "$start_b" ] && [ "$beat_n" -lt "$start_b" ]; then
  pass "second stand-in bgB starts only after bgA wrote its beat"
else
  fail "bgB start ($start_b) not after bgA beat ($beat_n)"
fi

state="$TMP/run/background-chain.state"
if grep -q '^silent bgB status=0$' "$state" 2>/dev/null; then
  pass "silent exit of bgB is recorded in background-chain.state"
else
  fail "no silent bgB record in $state"
fi

end_b=$(grep -n '^end bgB$' "$LOG" | head -1 | cut -d: -f1)
start_c=$(grep -n '^start bgC$' "$LOG" | head -1 | cut -d: -f1)
if [ -n "$end_b" ] && [ -n "$start_c" ] && [ "$end_b" -lt "$start_c" ]; then
  pass "next stand-in bgC starts after the silent exit"
else
  fail "bgC start ($start_c) not after bgB exit ($end_b)"
fi

missing=""
for n in lane bgA bgB bgC; do
  if ! grep -q "^start $n\$" "$LOG" || ! grep -q "^end $n\$" "$LOG"; then
    missing="$missing $n"
  fi
done
if [ -z "$missing" ]; then
  pass "every stand-in started and has completed by the end of the run"
else
  fail "stand-ins not started or not completed:$missing"
fi

if [ ! -e "$FIFO" ]; then
  pass "FIFO is removed once the list is done"
else
  fail "FIFO still exists: $FIFO"
fi

if [ "$fails" -eq 0 ]; then
  echo "ALL PASS"
  exit 0
fi
echo "$fails failure(s)"
exit 1
