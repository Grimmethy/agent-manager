'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const L = require('./lease-ledger.js');

const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const HOUR = 3600 * 1000;

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-settle-'));
  const pipelineDir = path.join(dir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
  return { dir, pipelineDir, env: { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes') } };
}

function writeRecord(w, id, extra = {}) {
  const file = path.join(w.pipelineDir, 'queue', 'adhoc', `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, ...extra }));
  return file;
}

function readRecord(w, id) {
  return JSON.parse(fs.readFileSync(path.join(w.pipelineDir, 'queue', 'adhoc', `${id}.json`), 'utf8'));
}

test('RENEW_CAP is two', () => {
  assert.equal(L.RENEW_CAP, 2);
});

test('an in-progress answer below the cap renews the lease: renewals goes up by one and the lease stays lent', async () => {
  const w = tmp();
  L.lendLease('t', 'grimm', { now: T0, env: w.env });
  writeRecord(w, 't', { leasedTo: 'grimm' });
  const out = await L.settleExpired({ askNode: async () => 'in-progress', pipelineDirs: [w.pipelineDir], now: T0 + HOUR, env: w.env });
  assert.deepEqual(out.renewed.map((r) => r.taskId), ['t']);
  const row = L.leaseFor('t', w.env);
  assert.equal(row.renewals, 1);
  assert.equal(row.state, 'lent');
  assert.equal(row.expiresAt, new Date(T0 + 2 * HOUR).toISOString());
  assert.equal(readRecord(w, 't').leasedTo, 'grimm');
});

test('an in-progress answer at the cap reclaims the lease: expired, leasedTo cleared, task back in the pool', async () => {
  const w = tmp();
  L.lendLease('t', 'grimm', { now: T0, env: w.env });
  writeRecord(w, 't', { leasedTo: 'grimm' });
  const ask = async () => 'in-progress';
  const pipelineDirs = [w.pipelineDir];
  await L.settleExpired({ askNode: ask, pipelineDirs, now: T0 + HOUR, env: w.env });
  await L.settleExpired({ askNode: ask, pipelineDirs, now: T0 + 2 * HOUR, env: w.env });
  assert.equal(L.leaseFor('t', w.env).renewals, L.RENEW_CAP);
  const out = await L.settleExpired({ askNode: ask, pipelineDirs, now: T0 + 3 * HOUR, env: w.env });
  assert.deepEqual(out.renewed, []);
  assert.deepEqual(out.released.map((r) => r.taskId), ['t']);
  assert.equal(L.leaseFor('t', w.env).state, 'expired');
  assert.equal(readRecord(w, 't').leasedTo, undefined);
});

test('a merged answer closes the lease and clears leasedTo', async () => {
  const w = tmp();
  L.lendLease('t', 'grimm', { now: T0, env: w.env });
  writeRecord(w, 't', { leasedTo: 'grimm' });
  const out = await L.settleExpired({ askNode: async () => 'merged', pipelineDirs: [w.pipelineDir], now: T0 + HOUR, env: w.env });
  assert.deepEqual(out.merged.map((r) => r.taskId), ['t']);
  assert.equal(L.leaseFor('t', w.env).state, 'merged');
  assert.equal(readRecord(w, 't').leasedTo, undefined);
});

test('findOrphanedLeasedTo flags a task whose leasedTo names a node with no lent lease, and nothing when the lease is lent', () => {
  const tasks = [{ id: 't1', leasedTo: 'n1' }, { id: 't2', leasedTo: 'n2' }];
  const leases = [{ taskId: 't1', nodeId: 'n1', state: 'lent' }];
  assert.deepEqual(L.findOrphanedLeasedTo(tasks, leases), [{ taskId: 't2', node: 'n2' }]);
  assert.deepEqual(L.findOrphanedLeasedTo([{ id: 't1', leasedTo: 'n1' }], leases), []);
});
