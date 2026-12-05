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

const { dispatchClaimNext, dispatchRelease } = require('./dispatch-claim');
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

// --- FF-6: a node's registry heartbeat keeps its claim alive; dispatchRelease gives an entry back ---

const nodeSeen = (map) => (id) => (id in map ? map[id] : null);
const nodeOpts = (map) => ({ instancesDir, now: NOW_MS, nodeLastSeen: nodeSeen(map) });

test('a node entry with a fresh registry lastSeen (no instance file) is not reclaimed', () => {
  const a = entry(['node'], { claimedBy: 'grimm', claimedAt: fresh, takenAt: fresh });
  writeQueue([a]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', nodeOpts({ grimm: fresh })), null);
  assert.strictEqual(readQueue()[0].claimedBy, 'grimm');
});

test('a node entry whose registry lastSeen is older than the threshold is reclaimed and logged', () => {
  const a = entry(['node'], { claimedBy: 'grimm-old', claimedAt: stale, takenAt: stale });
  writeQueue([a]);
  const got = dispatchClaimNext('worker-2', 'node', nodeOpts({ 'grimm-old': stale }));
  assert.strictEqual(got.id, a.id);
  assert.strictEqual(got.claimedBy, 'worker-2');
  assert.match(fs.readFileSync(path.join(tmp, 'dispatch-queue-history.log'), 'utf8'), /reclaimed from grimm-old \(heartbeat stale\)/);
});

test('an id known neither as an instance nor as a registered node is reclaimed', () => {
  const a = entry(['node'], { claimedBy: 'nobody', claimedAt: fresh, takenAt: fresh });
  writeQueue([a]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', nodeOpts({})).id, a.id);
});

test('an instance heartbeat file beats the registry in both directions', () => {
  writeHeartbeat('both-a', stale);
  const a = entry(['node'], { claimedBy: 'both-a', claimedAt: fresh, takenAt: fresh });
  writeQueue([a]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', nodeOpts({ 'both-a': fresh })).id, a.id, 'stale file, fresh registry: reclaimed');
  writeHeartbeat('both-b', fresh);
  const b = entry(['node'], { claimedBy: 'both-b', claimedAt: stale, takenAt: stale });
  writeQueue([b]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', nodeOpts({ 'both-b': stale })), null, 'fresh file, stale registry: kept');
});

test('an unparseable instance file counts as stale even when the registry knows the id', () => {
  fs.writeFileSync(path.join(instancesDir, 'bad-file.json'), '{not json');
  const a = entry(['node'], { claimedBy: 'bad-file', claimedAt: fresh, takenAt: fresh });
  writeQueue([a]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', nodeOpts({ 'bad-file': fresh })).id, a.id);
});

test('without an injected lookup the real node registry (nodes.json) keeps a node claim alive', () => {
  const nodesDir = path.join(tmp, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ 'reg-node': { id: 'reg-node', lastSeen: fresh }, 'reg-old': { id: 'reg-old', lastSeen: stale } }));
  const env = Object.assign({}, process.env, { AGENT_MANAGER_NODES_DIR: nodesDir });
  const live = entry(['node'], { claimedBy: 'reg-node', claimedAt: fresh, takenAt: fresh });
  writeQueue([live]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', { instancesDir, now: NOW_MS, env }), null);
  const old = entry(['node'], { claimedBy: 'reg-old', claimedAt: stale, takenAt: stale });
  writeQueue([old]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', { instancesDir, now: NOW_MS, env }).id, old.id);
});

test('dispatchRelease clears only the named claimant\'s entry and keeps the queue order', () => {
  const a = entry(['node'], { taskId: 'rel-a' });
  const b = entry(['node'], { taskId: 'rel-b', claimedBy: 'grimm', claimedAt: fresh, takenAt: fresh });
  const c = entry(['node'], { taskId: 'rel-c' });
  writeQueue([a, b, c]);
  assert.strictEqual(dispatchRelease('rel-b', 'grimm', { now: NOW_MS }), 1);
  const q = readQueue();
  assert.deepStrictEqual(q.map((e) => e.taskId), ['rel-a', 'rel-b', 'rel-c']);
  assert.strictEqual(q[1].claimedBy, undefined);
  assert.strictEqual(q[1].claimedAt, undefined);
  assert.strictEqual(q[1].takenAt, undefined);
  assert.match(fs.readFileSync(path.join(tmp, 'dispatch-queue-history.log'), 'utf8'), /released by grimm/);
});

test('dispatchRelease by another claimant or for an unknown task changes nothing and writes nothing', () => {
  const b = entry(['node'], { taskId: 'rel-keep', claimedBy: 'grimm', claimedAt: fresh, takenAt: fresh });
  writeQueue([b]);
  const past = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE, past, past);
  const before = fs.statSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE).mtimeMs;
  assert.strictEqual(dispatchRelease('rel-keep', 'someone-else', { now: NOW_MS }), 0);
  assert.strictEqual(dispatchRelease('no-such-task', 'grimm', { now: NOW_MS }), 0);
  assert.strictEqual(readQueue()[0].claimedBy, 'grimm');
  assert.strictEqual(fs.statSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE).mtimeMs, before);
  assert.doesNotMatch(fs.readFileSync(path.join(tmp, 'dispatch-queue-history.log'), 'utf8'), /released by someone-else/);
});

test('a released entry can be claimed again at once', () => {
  const b = entry(['node'], { taskId: 'rel-again', claimedBy: 'grimm', claimedAt: fresh, takenAt: fresh });
  writeQueue([b]);
  dispatchRelease('rel-again', 'grimm', { now: NOW_MS });
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', nodeOpts({ grimm: fresh })).taskId, 'rel-again');
});

test('an instance path that cannot be read (not just missing) counts as stale even when the registry knows the id', () => {
  fs.mkdirSync(path.join(instancesDir, 'unreadable.json'), { recursive: true });
  const a = entry(['node'], { claimedBy: 'unreadable', claimedAt: fresh, takenAt: fresh });
  writeQueue([a]);
  assert.strictEqual(dispatchClaimNext('worker-2', 'node', nodeOpts({ unreadable: fresh })).id, a.id);
});

// --- skipTaskIds: entries a claimer must not take are passed over without being claimed ---

test('skipTaskIds passes over the listed tasks without claiming them and takes the next eligible entry', () => {
  const a = entry(['node'], { taskId: 'skip-a' });
  const b = entry(['node'], { taskId: 'skip-b' });
  const c = entry(['node'], { taskId: 'take-c' });
  writeQueue([a, b, c]);
  const got = dispatchClaimNext('worker-1', 'node', { ...opts(), skipTaskIds: ['skip-a', 'skip-b'] });
  assert.strictEqual(got.taskId, 'take-c');
  const q = readQueue();
  assert.strictEqual(q.find((e) => e.taskId === 'skip-a').claimedBy, undefined);
  assert.strictEqual(q.find((e) => e.taskId === 'skip-b').claimedBy, undefined);
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', { ...opts(), skipTaskIds: ['skip-a', 'skip-b'] }), null);
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', opts()).taskId, 'skip-a', 'without the list the entry is taken');
});

test('skipTaskIds that is not a list changes nothing', () => {
  writeQueue([entry(['node'], { taskId: 'x1' })]);
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', { ...opts(), skipTaskIds: 'x1' }).taskId, 'x1');
});
