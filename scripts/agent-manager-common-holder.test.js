'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Guard for the bash priority-backoff GATE in scripts/agent-manager-common.sh's
// acquire_single_flight_lock(): the backoff runs only when BOTH
//   - AGENT_MANAGER_PRIORITY_HOLDER is unset/empty (the chat turn's own node child sets it
//     to skip the backoff entirely), AND
//   - the optional 2nd argument "skip" is unset/empty (apply-task.sh's task-move lock).
// That is `if [[ -z "$HOLDER" && -z "$skip" ]]`. Each of the four combinations is pinned
// here, so a `&&` -> `||` change in that gate fails at least one case:
//   1. holder unset, skip set      -> no backoff, returns rc=0 (mutant: backoff, blocks)
//   2. holder set,   skip unset    -> no backoff, returns rc=0 (mutant: backoff, blocks)
//   3. holder unset, skip unset    -> backoff, still blocked (timeout 124)
//   4. holder set,   skip set      -> no backoff, returns rc=0
//
// Like scripts/agent-manager-common-skip.test.js, these source the REAL shipped function in
// a throwaway bash with a fresh INSTANCES_DIR and a fresh .discuss-waiting/ marker, so the
// backoff would engage if the gate allowed it. Every case sets DISCUSS_PRIORITY_MAX_WAIT_SEC
// explicitly (120s) so the ceiling never depends on the 900s default. Non-blocking cases use
// `timeout 10` as a hard cap (status 124 == wrongly stuck in backoff, reported as a failure);
// the blocking case uses `timeout 5` as the inherent "still blocked" assertion.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const COMMON_SH = path.join(__dirname, 'agent-manager-common.sh');

// Explicit backoff ceiling for every case (see header).
const MAX_WAIT_LINE = 'DISCUSS_PRIORITY_MAX_WAIT_SEC=120';

function freshInstancesDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfl-holder-test-'));
  // Simulated active-priority condition: a Discuss waiter dropped a marker THIS instant, so it
  // is fresh (age < the function's 15s freshness window). mtime set explicitly to now.
  const dsc = path.join(dir, '.discuss-waiting');
  fs.mkdirSync(dsc);
  const marker = path.join(dsc, `waiter-${process.pid}-${Date.now()}`);
  fs.writeFileSync(marker, 'discuss-turn marker\n');
  const now = new Date();
  fs.utimesSync(marker, now, now);
  return dir;
}

// holderValue: a string sets AGENT_MANAGER_PRIORITY_HOLDER for the child; null unsets it, so
// an inherited value from the test runner's environment can never leak into a case.
function acquireScript(instancesDir, key, skipArg, holderValue) {
  const skipTok = skipArg ? `"${skipArg}"` : '';
  const holderLine = holderValue === null
    ? 'unset AGENT_MANAGER_PRIORITY_HOLDER'
    : `export AGENT_MANAGER_PRIORITY_HOLDER=${JSON.stringify(holderValue)}`;
  return [
    'set -u',
    `INSTANCES_DIR=${JSON.stringify(instancesDir)}`,
    MAX_WAIT_LINE,
    holderLine,
    `source ${JSON.stringify(COMMON_SH)}`,
    `acquire_single_flight_lock "${key}" ${skipTok}; rc=$?`,
    'echo "rc=$rc"',
  ].join('\n');
}

test('holder unset + skip set: the gate is closed, so the call returns rc=0 without backoff', () => {
  const dir = freshInstancesDir();
  try {
    const script = acquireScript(dir, 'move.holder-case-1', 'skip', null);
    const r = spawnSync('timeout', ['10', 'bash', '-c', script], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, `holder unset + skip set must return within the 10s cap, not sit in backoff (got status ${r.status}): ` + r.stdout + r.stderr);
    assert.match(r.stdout, /rc=0/, 'holder unset + skip set must acquire the free lock: ' + r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('holder set + skip unset: the gate is closed, so the call returns rc=0 without backoff', () => {
  const dir = freshInstancesDir();
  try {
    const script = acquireScript(dir, 'model.holder-case-2', null, 'chat-turn');
    const r = spawnSync('timeout', ['10', 'bash', '-c', script], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, `holder set must skip the backoff even without skip arg (got status ${r.status}): ` + r.stdout + r.stderr);
    assert.match(r.stdout, /rc=0/, 'holder set must acquire the free lock: ' + r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('holder unset + skip unset: the gate is open, so the waiter stays blocked in backoff (timeout 124)', () => {
  const dir = freshInstancesDir();
  try {
    const script = acquireScript(dir, 'move.holder-case-3', null, null);
    const r = spawnSync('timeout', ['5', 'bash', '-c', script], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 124, `holder unset + skip unset with a fresh marker must stay blocked in backoff -- expected timeout(124), got ${r.status}: ` + r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('holder set + skip set: the gate is closed, so the call returns rc=0 without backoff', () => {
  const dir = freshInstancesDir();
  try {
    const script = acquireScript(dir, 'move.holder-case-4', 'skip', 'chat-turn');
    const r = spawnSync('timeout', ['10', 'bash', '-c', script], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, `holder set + skip set must return within the 10s cap (got status ${r.status}): ` + r.stdout + r.stderr);
    assert.match(r.stdout, /rc=0/, 'holder set + skip set must acquire the free lock: ' + r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
