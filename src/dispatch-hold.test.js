'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-hold-'));
process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(tmp, 'dispatch-queue.json');
const instancesDir = path.join(tmp, 'instances');
fs.mkdirSync(instancesDir, { recursive: true });

const { hasLiveDispatchClaim, withoutLiveDispatchClaims } = require('./dispatch-hold');
const { writeQueue } = require('./dispatch-queue-store');
const { STALE_HEARTBEAT_SECONDS } = require('./heartbeat-thresholds');

const NOW = Date.parse('2026-12-05T12:00:00Z');
const fresh = new Date(NOW - 10 * 1000).toISOString();
const old = new Date(NOW - (STALE_HEARTBEAT_SECONDS + 60) * 1000).toISOString();
const entry = (taskId, extra = {}) => Object.assign({ id: crypto.randomUUID(), taskId, project: 'p', laneTypes: ['node'], size: 'normal', reason: 'r' }, extra);
const seen = (map) => (id) => (id in map ? map[id] : null);
const opts = (map = {}) => ({ now: NOW, instancesDir, nodeLastSeen: seen(map) });

test('a claim by the node with a fresh registry lastSeen is live', () => {
  writeQueue([entry('t1', { claimedBy: 'grimm', claimedAt: fresh, takenAt: fresh })]);
  assert.equal(hasLiveDispatchClaim('t1', 'grimm', opts({ grimm: fresh })), true);
});

test('a claim whose node heartbeat is stale or unknown is not live', () => {
  writeQueue([entry('t2', { claimedBy: 'grimm', claimedAt: fresh, takenAt: fresh })]);
  assert.equal(hasLiveDispatchClaim('t2', 'grimm', opts({ grimm: old })), false);
  assert.equal(hasLiveDispatchClaim('t2', 'grimm', opts({})), false);
});

test('a claim held by a different node, an unclaimed entry and a task with no entry are not live', () => {
  writeQueue([entry('t3', { claimedBy: 'other', claimedAt: fresh, takenAt: fresh }), entry('t4')]);
  assert.equal(hasLiveDispatchClaim('t3', 'grimm', opts({ grimm: fresh, other: fresh })), false);
  assert.equal(hasLiveDispatchClaim('t4', 'grimm', opts({ grimm: fresh })), false);
  assert.equal(hasLiveDispatchClaim('missing', 'grimm', opts({ grimm: fresh })), false);
});

test('an instance heartbeat file is judged like dispatchClaimNext judges it', () => {
  fs.writeFileSync(path.join(instancesDir, 'lane-x.json'), JSON.stringify({ lastHeartbeat: fresh }));
  writeQueue([entry('t5', { claimedBy: 'lane-x', claimedAt: fresh, takenAt: fresh })]);
  assert.equal(hasLiveDispatchClaim('t5', 'lane-x', opts({ 'lane-x': old })), true);
});

test('bad arguments and an unreadable queue file answer false and never throw', () => {
  assert.equal(hasLiveDispatchClaim('', 'grimm', opts()), false);
  assert.equal(hasLiveDispatchClaim('t1', '', opts()), false);
  assert.equal(hasLiveDispatchClaim(undefined, undefined, opts()), false);
  fs.writeFileSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE, '{not json');
  assert.equal(hasLiveDispatchClaim('t1', 'grimm', opts({ grimm: fresh })), false);
});

test('withoutLiveDispatchClaims drops only the orphans a live claim holds', () => {
  writeQueue([entry('o1', { claimedBy: 'grimm', claimedAt: fresh, takenAt: fresh }), entry('o2', { claimedBy: 'old-node', claimedAt: old, takenAt: old })]);
  const orphans = [{ taskId: 'o1', node: 'grimm' }, { taskId: 'o2', node: 'old-node' }, { taskId: 'o3', node: 'grimm' }];
  assert.deepEqual(withoutLiveDispatchClaims(orphans, opts({ grimm: fresh, 'old-node': old })).map((o) => o.taskId), ['o2', 'o3']);
  assert.deepEqual(withoutLiveDispatchClaims(undefined, opts()), []);
});

test('the registry server filters its orphan leasedTo log through withoutLiveDispatchClaims (wiring)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-registry-server.js'), 'utf8');
  assert.match(src, /for \(const o of withoutLiveDispatchClaims\(findOrphanedLeasedTo\(/);
  assert.match(src, /require\('\.\/dispatch-hold\.js'\)/);
});
