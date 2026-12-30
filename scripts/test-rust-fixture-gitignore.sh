#!/usr/bin/env bash
# Checks that fixtures/rust-fixture/.gitignore keeps cargo build output out of git.
# Read-only: inspects the working tree and runs read-only git only.
set -u

root="$(git rev-parse --show-toplevel)" || exit 1
cd "$root" || exit 1

f="fixtures/rust-fixture/.gitignore"
if [ ! -f "$f" ]; then
  echo "FAIL: $f is missing"
  exit 1
fi

lines="$(grep -v '^[[:space:]]*$' "$f")"
expected=$'/target\nCargo.lock'
if [ "$lines" != "$expected" ]; then
  echo "FAIL: $f non-empty lines are not exactly /target and Cargo.lock"
  exit 1
fi

for p in fixtures/rust-fixture/target/x fixtures/rust-fixture/Cargo.lock; do
  if ! git check-ignore -q "$p"; then
    echo "FAIL: $p is not ignored by git"
    exit 1
  fi
done

echo "PASS: rust-fixture .gitignore is correct"
exit 0
