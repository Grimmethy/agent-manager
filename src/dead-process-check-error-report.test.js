'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

process.env.AGENT_MANAGER_LOCAL_GPU = '3090'; // lane ids: worker-3090 -- src/lanes.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { deadProcessCheck } = require('./dead-process-check.js');

function tempInstancesDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dead-process-check-error-report-'));
}

function writeHeartbeat(dir, instanceId, fields) {
  fs.writeFileSync(path.join(dir, `${instanceId}.json`), JSON.stringify({ instanceId, ...fields }));
}

// Case C: a restart check that throws for one worker is reported by id with the error,
// and the other dead workers in the same tick are still checked and restarted.
test('a restart check that throws is reported with the worker id and error, and other workers are still checked', async () => {
  const dir = tempInstancesDir();
  const staleTime = new Date(Date.now() - 400_000).toISOString(); // > 300s STALE_HEARTBEAT_SECONDS
  writeHeartbeat(dir, 'worker-3090', { pid: 999991, lastHeartbeat: staleTime });
  writeHeartbeat(dir, 'reviewer', { pid: 999992, lastHeartbeat: staleTime });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  // Fake killDraftChild: throws only for worker-3090's pid, so that heartbeat's processing fails
  // after the pid check and before its restart action is emitted.
  const killDraftChild = ({ heartbeatPid }) => {
    if (heartbeatPid === 999991) throw new Error('injected kill failure');
  };

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), killDraftChild });

  const failed = actions.find((a) => a.instanceId === 'worker-3090');
  assert.ok(failed, 'the failing worker must appear in the report');
  assert.equal(failed.action, 'flag');
  assert.match(failed.reason, /injected kill failure/);

  const other = actions.find((a) => a.instanceId === 'reviewer');
  assert.ok(other, 'the remaining worker must still be checked');
  assert.equal(other.action, 'restart');
});

// Per-worker error isolation, failing heartbeat sorted BEFORE the healthy one. Heartbeat files are read in name order
// ('ollama-proxy.json' < 'reviewer.json'), so a loop that stops at the first error would never reach 'reviewer'.
test('a failing heartbeat listed before a healthy dead one does not stop the check: the healthy one still restarts', async () => {
  const dir = tempInstancesDir();
  const staleTime = new Date(Date.now() - 400_000).toISOString();
  writeHeartbeat(dir, 'ollama-proxy', { pid: 999993, lastHeartbeat: staleTime });
  writeHeartbeat(dir, 'reviewer', { pid: 999994, lastHeartbeat: staleTime });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const killDraftChild = ({ heartbeatPid }) => {
    if (heartbeatPid === 999993) throw new Error('injected kill failure before healthy worker');
  };

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), killDraftChild });

  const failed = actions.filter((a) => a.instanceId === 'ollama-proxy');
  assert.equal(failed.length, 1, 'the failing heartbeat must appear exactly once');
  assert.equal(failed[0].action, 'flag');
  assert.match(failed[0].reason, /restart check failed: injected kill failure before healthy worker/);

  const healthy = actions.filter((a) => a.instanceId === 'reviewer');
  assert.equal(healthy.length, 1, 'the healthy dead worker must still be restarted');
  assert.equal(healthy[0].action, 'restart');
  assert.equal(healthy[0].script, 'review-runner.sh');
});

// A failing worker produces exactly one report entry: no extra restart entry for the same instanceId.
test('a restart check that throws yields exactly one report entry for that worker, and no restart entry', async () => {
  const dir = tempInstancesDir();
  const staleTime = new Date(Date.now() - 400_000).toISOString();
  writeHeartbeat(dir, 'worker-3090', { pid: 999995, lastHeartbeat: staleTime });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const killDraftChild = () => {
    throw new Error('injected kill failure once');
  };

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), killDraftChild });

  const forWorker = actions.filter((a) => a.instanceId === 'worker-3090');
  assert.equal(forWorker.length, 1, 'exactly one entry for the failing worker');
  assert.equal(forWorker[0].action, 'flag');
  assert.equal(forWorker.some((a) => a.action === 'restart' || a.action === 'restart-after-kill'), false);
});

// A healthy dead worker (no throw) is restarted with the normal reason and carries no error text.
test('a healthy dead worker restarts with the normal reason and no restart-check-failed text', async () => {
  const dir = tempInstancesDir();
  const staleTime = new Date(Date.now() - 400_000).toISOString();
  writeHeartbeat(dir, 'worker-3090', { pid: 999996, lastHeartbeat: staleTime });
  const cooldownPath = path.join(dir, '.watchdog-restart-cooldown.json');

  const killDraftChild = () => {};

  const actions = await deadProcessCheck({ instancesDir: dir, cooldownPath, now: Date.now(), killDraftChild });

  const entry = actions.find((a) => a.instanceId === 'worker-3090');
  assert.ok(entry, 'the healthy dead worker must appear in the report');
  assert.equal(entry.action, 'restart');
  assert.equal(entry.script, 'local-worker.sh');
  assert.match(entry.reason, /process confirmed gone/);
  assert.doesNotMatch(entry.reason, /restart check failed/);
});
