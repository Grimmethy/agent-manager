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
