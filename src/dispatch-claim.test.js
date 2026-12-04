'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-claim-'));
process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(tmp, 'dispatch-queue.json');
const instancesDir = path.join(tmp, 'instances');
fs.mkdirSync(instancesDir, { recursive: true });

const { dispatchClaimNext } = require('./dispatch-claim');
const { writeQueue, readQueue } = require('./dispatch-queue-store');

function entry(laneTypes, extra = {}) {
  return Object.assign({
    id: crypto.randomUUID(), taskId: 't-' + Math.random().toString(36).slice(2), project: 'p',
    laneTypes, size: 'normal', reason: 'r',
  }, extra);
}

function writeHeartbeat(id, lastHeartbeat) {
  fs.writeFileSync(path.join(instancesDir, `${id}.json`), JSON.stringify({ instanceId: id, lastHeartbeat }));
}

const opts = () => ({ instancesDir, now: Date.parse('2026-12-04T12:00:00Z') });
const fresh = new Date(Date.parse('2026-12-04T12:00:00Z') - 10 * 1000).toISOString();
const stale = new Date(Date.parse('2026-12-04T12:00:00Z') - 3600 * 1000).toISOString();

test('returns null when queue is empty', () => {
  writeQueue([]);
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', opts()), null);
});

test('lane filter: non-matching laneType is never claimed; all matches', () => {
  const a = entry(['ornith']);
  const b = entry(['all']);
  writeQueue([a, b]);
  const got = dispatchClaimNext('worker-1', 'node', opts());
  assert.strictEqual(got.id, b.id);
  assert.strictEqual(got.claimedBy, 'worker-1');
  assert.ok(got.claimedAt && got.takenAt);
});

test('first eligible entry in array order is taken', () => {
  const a = entry(['node']);
  const b = entry(['node']);
  writeQueue([a, b]);
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', opts()).id, a.id);
});

test('two sequential claims never return the same entry; second returns null', () => {
  const a = entry(['node']);
  writeQueue([a]);
  const first = dispatchClaimNext('worker-1', 'node', opts());
  writeHeartbeat('worker-1', fresh);
  const second = dispatchClaimNext('worker-2', 'node', opts());
  assert.strictEqual(first.id, a.id);
  assert.strictEqual(second, null);
});

test('fresh heartbeat is not reclaimed', () => {
  writeHeartbeat('worker-1', fresh);
  const a = entry(['node'], { claimedBy: 'worker-1', claimedAt: fresh, takenAt: fresh });
  writeQueue([a]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', opts()), null);
});

test('stale heartbeat is reclaimed and history line is written', () => {
  writeHeartbeat('worker-9', stale);
  const a = entry(['node'], { claimedBy: 'worker-9', claimedAt: stale, takenAt: stale });
  writeQueue([a]);
  const got = dispatchClaimNext('worker-2', 'node', opts());
  assert.strictEqual(got.id, a.id);
  assert.strictEqual(got.claimedBy, 'worker-2');
  const hist = fs.readFileSync(path.join(tmp, 'dispatch-queue-history.log'), 'utf8');
  assert.match(hist, /reclaimed from worker-9 \(heartbeat stale\)/);
});

test('busy lock throws instead of returning null', () => {
  writeQueue([entry(['node'])]);
  const lock = path.join(tmp, 'dispatch-queue.lock');
  fs.writeFileSync(lock, '');
  assert.throws(() => dispatchClaimNext('worker-1', 'node', opts()), /lock busy/);
  fs.unlinkSync(lock);
});

test('persisted queue reflects the claim', () => {
  const a = entry(['node']);
  writeQueue([a]);
  dispatchClaimNext('worker-1', 'node', opts());
  assert.strictEqual(readQueue()[0].claimedBy, 'worker-1');
});
