'use strict';

// Holder record in the bash acquire path: written after a successful acquire, reported on timeout, and a refused endpoint marks it stale and frees the flock.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');

const COMMON = path.resolve(__dirname, 'agent-manager-common.sh');

function run(dir, script, env = {}) {
  return spawnSync('bash', ['-c', `source ${JSON.stringify(COMMON)}\n${script}`], {
    env: { ...process.env, INSTANCES_DIR: dir, AGENT_MANAGER_INSTANCE_ID: 'lane-a', AGENT_MANAGER_TASK_ID: 'task-1', ...env },
    encoding: 'utf8',
  });
}

function closedPort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

test('acquire writes the holder record; a timed-out waiter reports it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holder-'));
  const r = run(dir, `
acquire_single_flight_lock k1; echo "rc=$?"
(AGENT_MANAGER_INSTANCE_ID=lane-b SINGLE_FLIGHT_LOCK_TIMEOUT_SECS=2 acquire_single_flight_lock k1 skip; echo "rc2=$?")
`);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, '.pipeline-single-flight.k1.lock.holder.json'), 'utf8'));
  assert.strictEqual(rec.lane, 'lane-a');
  assert.strictEqual(rec.task, 'task-1');
  assert.ok(rec.since && rec.endpointKey);
  assert.match(r.stdout, /rc=0/);
  assert.match(r.stdout, /rc2=1/);
  assert.match(r.stderr, /lock acquisition timed out/);
  assert.match(r.stderr, /held by lane=lane-a task=task-1/);
});

test('refused holder endpoint marks the record stale, keeps it and frees the lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holder-'));
  const port = await closedPort();
  const r = run(dir, `
OLLAMA_URL=http://127.0.0.1:${port} acquire_single_flight_lock k2; echo "rc=$?"
cp "$INSTANCES_DIR/.pipeline-single-flight.k2.lock.holder.json" "$INSTANCES_DIR/snapshot.json"
SINGLE_FLIGHT_LOCK_TIMEOUT_SECS=3 acquire_single_flight_lock k2 skip; echo "rc2=$?"
`);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8'));
  assert.strictEqual(rec.stale, true);
  assert.match(r.stdout, /rc=1/);
  assert.match(r.stdout, /rc2=0/);
});

test('a failed holder write does not fail an acquired lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holder-'));
  const r = run(dir, `PACKAGE_SRC_DIR=/nonexistent-src acquire_single_flight_lock k3; echo "rc=$?"`);
  assert.match(r.stdout, /rc=0/);
  assert.match(r.stderr, /could not write holder record/);
});
