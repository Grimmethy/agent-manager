'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-claim-'));
process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(tmp, 'dispatch-queue.json');
const instancesDir = path.join(tmp, 'instances');
fs.mkdirSync(instancesDir, { recursive: true });

const { dispatchClaimNext } = require('./dispatch-claim');
const { writeQueue, readQueue } = require('./dispatch-queue-store');
const { STALE_HEARTBEAT_SECONDS } = require('./heartbeat-thresholds');

const NOW_MS = Date.parse('2026-12-04T12:00:00Z');

function entry(laneTypes, extra = {}) {
  return Object.assign({
    id: crypto.randomUUID(), taskId: 't-' + Math.random().toString(36).slice(2), project: 'p',
    laneTypes, size: 'normal', reason: 'r',
  }, extra);
}

function writeHeartbeat(id, lastHeartbeat) {
  fs.writeFileSync(path.join(instancesDir, `${id}.json`), JSON.stringify({ instanceId: id, lastHeartbeat }));
}

const opts = () => ({ instancesDir, now: NOW_MS });
const fresh = new Date(NOW_MS - 10 * 1000).toISOString();
const stale = new Date(NOW_MS - (STALE_HEARTBEAT_SECONDS + 60) * 1000).toISOString();

// Child process script: one real claim attempt against the shared queue file.
// Prints 'claimed', 'null', or 'error: <message>' to stdout.
const CHILD_SCRIPT = [
  "const { dispatchClaimNext } = require(process.argv[1]);",
  "try {",
  "  const got = dispatchClaimNext(process.argv[2], 'node', { instancesDir: process.argv[3], now: Date.parse('2026-12-04T12:00:00Z') });",
  "  process.stdout.write(got ? 'claimed' : 'null');",
  "} catch (err) {",
  "  process.stdout.write('error: ' + err.message);",
  "}",
].join('\n');

function runClaimProcess(id) {
  return new Promise((resolve, reject) => {
    const modPath = path.join(__dirname, 'dispatch-claim.js');
    const child = spawn(process.execPath, ['-e', CHILD_SCRIPT, modPath, id, instancesDir], { env: process.env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => resolve(out.trim()));
  });
}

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

test("laneType 'node' claims only 'node' or 'all' entries, skipping 'ornith' ahead of it", () => {
  const x = entry(['ornith']);
  const y = entry(['node']);
  const z = entry(['all']);
  writeQueue([x, y, z]);
  writeHeartbeat('worker-1', fresh);
  writeHeartbeat('worker-2', fresh);
  const first = dispatchClaimNext('worker-1', 'node', opts());
  assert.strictEqual(first.id, y.id);
  const second = dispatchClaimNext('worker-2', 'node', opts());
  assert.strictEqual(second.id, z.id);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', opts()), null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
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

test('concurrent claims from two processes: exactly one winner', async () => {
  writeQueue([entry(['node'])]);
  // Fresh heartbeats for both contenders. Without them, a missing heartbeat counts as stale,
  // so the second process could reclaim the entry the first one just claimed.
  writeHeartbeat('worker-a', fresh);
  writeHeartbeat('worker-b', fresh);
  const results = await Promise.all([runClaimProcess('worker-a'), runClaimProcess('worker-b')]);
  const winners = results.filter((r) => r === 'claimed');
  assert.strictEqual(winners.length, 1, 'results: ' + results.join(', '));
  const loser = results.find((r) => r !== 'claimed');
  assert.ok(loser === 'null' || /^error: .*lock busy/.test(loser), 'unexpected loser result: ' + loser);
  const q = readQueue();
  assert.strictEqual(q.length, 1);
  assert.ok(['worker-a', 'worker-b'].includes(q[0].claimedBy), 'claimedBy: ' + q[0].claimedBy);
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
