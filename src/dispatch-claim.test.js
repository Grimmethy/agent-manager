'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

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

const { dispatchClaimNext, dispatchRelease, releaseOrphanedClaims, ORPHAN_CLAIM_GRACE_SECONDS } = require('./dispatch-claim');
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

// --- onlyTaskId: a restricted claim takes exactly the named entry, or nothing ---

test('onlyTaskId: a target held by another holder returns null and writes nothing (no stale takeover)', () => {
  writeHeartbeat('only-holder', stale);
  const held = entry(['node'], { taskId: 'only-held', claimedBy: 'only-holder', claimedAt: fresh, takenAt: fresh });
  writeQueue([held]);
  const past = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE, past, past);
  const before = fs.statSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE).mtimeMs;
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', { ...opts(), onlyTaskId: 'only-held' }), null);
  assert.strictEqual(readQueue()[0].claimedBy, 'only-holder');
  assert.strictEqual(fs.statSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE).mtimeMs, before);
});

test('onlyTaskId: a free target is claimed and returned; other entries are left alone', () => {
  writeQueue([entry(['node'], { taskId: 'only-a' }), entry(['node'], { taskId: 'only-b' })]);
  const got = dispatchClaimNext('worker-1', 'node', { ...opts(), onlyTaskId: 'only-b' });
  assert.strictEqual(got.taskId, 'only-b');
  assert.strictEqual(got.claimedBy, 'worker-1');
  const q = readQueue();
  assert.strictEqual(q.find((e) => e.taskId === 'only-a').claimedBy, undefined);
});

test('onlyTaskId: a missing target returns null', () => {
  writeQueue([entry(['node'], { taskId: 'only-c' })]);
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', { ...opts(), onlyTaskId: 'no-such-task' }), null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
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

// --- orphaned claims (FF-1 of 'Dispatch claims never leak') ---
const longAgo = new Date(NOW_MS - (ORPHAN_CLAIM_GRACE_SECONDS + 60) * 1000).toISOString();
const justNow = new Date(NOW_MS - (ORPHAN_CLAIM_GRACE_SECONDS - 60) * 1000).toISOString();
const histPath = () => path.join(path.dirname(process.env.AGENT_MANAGER_DISPATCH_QUEUE), 'dispatch-queue-history.log');
function writeInstance(id, fields) {
  fs.writeFileSync(path.join(instancesDir, `${id}.json`), JSON.stringify({ instanceId: id, lastHeartbeat: fresh, ...fields }));
}
function claimedEntry(taskId, by, at) { return entry(['ornith'], { taskId, claimedBy: by, claimedAt: at, takenAt: at }); }

test('orphans: an idle lane keeps its old claim no longer: it is released, logged and counted', () => {
  fs.rmSync(histPath(), { force: true });
  writeInstance('lane-idle', { status: 'idle', currentTaskId: null });
  writeQueue([claimedEntry('t-o1', 'lane-idle', longAgo)]);
  assert.strictEqual(releaseOrphanedClaims(opts()), 1);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
  assert.strictEqual(readQueue()[0].claimedAt, undefined);
  assert.strictEqual(readQueue()[0].takenAt, undefined);
  assert.match(fs.readFileSync(histPath(), 'utf8'), /released by lane-idle: not working it \(t-o1\)/);
});

test('orphans: the same claim inside the grace period stays', () => {
  writeInstance('lane-idle', { status: 'idle', currentTaskId: null });
  writeQueue([claimedEntry('t-o2', 'lane-idle', justNow)]);
  assert.strictEqual(releaseOrphanedClaims(opts()), 0);
  assert.strictEqual(readQueue()[0].claimedBy, 'lane-idle');
});

test('orphans: a lane that is working the task keeps it, a lane working another task loses an old claim', () => {
  writeInstance('lane-w', { status: 'working', currentTaskId: 't-o3' });
  writeInstance('lane-x', { status: 'working', currentTaskId: 'some-other-task' });
  writeQueue([claimedEntry('t-o3', 'lane-w', longAgo), claimedEntry('t-o4', 'lane-x', longAgo)]);
  assert.strictEqual(releaseOrphanedClaims(opts()), 1);
  const q = readQueue();
  assert.strictEqual(q[0].claimedBy, 'lane-w');
  assert.strictEqual(q[1].claimedBy, undefined);
});

test('orphans: a working status with no matching task id is judged by the task id, an idle status is judged even when the task id matches', () => {
  writeInstance('lane-i', { status: 'idle', currentTaskId: 't-o5' });
  writeQueue([claimedEntry('t-o5', 'lane-i', longAgo)]);
  assert.strictEqual(releaseOrphanedClaims(opts()), 1);
});

test('orphans: a claimant with no instance file, an unreadable file and a file without a status keep their claims', () => {
  fs.writeFileSync(path.join(instancesDir, 'lane-bad.json'), '{not json');
  writeHeartbeat('lane-nostatus', fresh);
  writeQueue([claimedEntry('t-o6', 'grimm', longAgo), claimedEntry('t-o7', 'lane-bad', longAgo), claimedEntry('t-o8', 'lane-nostatus', longAgo)]);
  assert.strictEqual(releaseOrphanedClaims(opts()), 0);
  assert.deepStrictEqual(readQueue().map((e) => e.claimedBy), ['grimm', 'lane-bad', 'lane-nostatus']);
});

test('orphans: unclaimed entries and an empty queue are left alone; nothing is written for 0 releases', () => {
  writeInstance('lane-idle', { status: 'idle', currentTaskId: null });
  writeQueue([entry(['ornith'], { taskId: 't-o9' })]);
  const before = fs.statSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE).mtimeMs;
  assert.strictEqual(releaseOrphanedClaims(opts()), 0);
  assert.strictEqual(fs.statSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE).mtimeMs, before);
  writeQueue([]);
  assert.strictEqual(releaseOrphanedClaims(opts()), 0);
});

test('orphans: dispatchClaimNext releases them first and hands out the freed entry', () => {
  fs.rmSync(histPath(), { force: true });
  writeInstance('lane-idle', { status: 'idle', currentTaskId: null });
  writeQueue([claimedEntry('t-o11', 'lane-idle', longAgo)]);
  const got = dispatchClaimNext('lane-new', 'ornith', opts());
  assert.strictEqual(got.taskId, 't-o11');
  assert.strictEqual(got.claimedBy, 'lane-new');
  assert.match(fs.readFileSync(histPath(), 'utf8'), /released by lane-idle: not working it \(t-o11\)/);
});

test('orphans: dispatchClaimNext saves the release even when no entry is eligible for the caller', () => {
  writeInstance('lane-idle', { status: 'idle', currentTaskId: null });
  writeQueue([entry(['haiku'], { taskId: 't-o12', claimedBy: 'lane-idle', claimedAt: longAgo, takenAt: longAgo })]);
  assert.strictEqual(dispatchClaimNext('lane-new', 'ornith', opts()), null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
});

test('orphans: the grace period is 600 seconds', () => {
  assert.strictEqual(ORPHAN_CLAIM_GRACE_SECONDS, 600);
});

test('orphans: a claim exactly at the grace stays, one second older is released', () => {
  writeInstance('lane-idle', { status: 'idle', currentTaskId: null });
  const exact = new Date(NOW_MS - ORPHAN_CLAIM_GRACE_SECONDS * 1000).toISOString();
  const over = new Date(NOW_MS - (ORPHAN_CLAIM_GRACE_SECONDS + 1) * 1000).toISOString();
  writeQueue([claimedEntry('t-o13', 'lane-idle', exact), claimedEntry('t-o14', 'lane-idle', over)]);
  assert.strictEqual(releaseOrphanedClaims(opts()), 1);
  assert.deepStrictEqual(readQueue().map((e) => e.claimedBy), ['lane-idle', undefined]);
});

// --- FF-2: claims of a node for tasks it does not have in flight ---
const { releaseUnheldNodeClaims } = require('./dispatch-claim');

test('unheld: an old claim of the node for a task not in flight is released, listed and logged; in-flight, young and other claimants stay', () => {
  fs.rmSync(histPath(), { force: true });
  writeQueue([claimedEntry('t-u1', 'grimm', longAgo), claimedEntry('t-u2', 'grimm', longAgo), claimedEntry('t-u3', 'grimm', justNow), claimedEntry('t-u4', 'other-node', longAgo)]);
  const out = releaseUnheldNodeClaims('grimm', ['t-u2'], { now: NOW_MS });
  assert.deepStrictEqual(out, ['t-u1']);
  assert.deepStrictEqual(readQueue().map((e) => e.claimedBy), [undefined, 'grimm', 'grimm', 'other-node']);
  assert.strictEqual(readQueue()[0].takenAt, undefined);
  assert.match(fs.readFileSync(histPath(), 'utf8'), /released by grimm: not in flight on the node \(t-u1\)/);
});

test('unheld: an empty in-flight list releases every old claim of the node, a missing list is treated as empty, and nothing is written for 0 releases', () => {
  writeQueue([claimedEntry('t-u5', 'grimm', longAgo), claimedEntry('t-u6', 'grimm', longAgo)]);
  assert.deepStrictEqual(releaseUnheldNodeClaims('grimm', [], { now: NOW_MS }).sort(), ['t-u5', 't-u6']);
  writeQueue([claimedEntry('t-u7', 'grimm', longAgo)]);
  assert.deepStrictEqual(releaseUnheldNodeClaims('grimm', undefined, { now: NOW_MS }), ['t-u7']);
  writeQueue([claimedEntry('t-u8', 'grimm', justNow)]);
  const before = fs.statSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE).mtimeMs;
  assert.deepStrictEqual(releaseUnheldNodeClaims('grimm', [], { now: NOW_MS }), []);
  assert.strictEqual(fs.statSync(process.env.AGENT_MANAGER_DISPATCH_QUEUE).mtimeMs, before);
  assert.throws(() => releaseUnheldNodeClaims('', [], {}), TypeError);
});

test('unheld: a claim exactly at the grace stays, unclaimed entries are untouched', () => {
  const exact = new Date(NOW_MS - ORPHAN_CLAIM_GRACE_SECONDS * 1000).toISOString();
  writeQueue([claimedEntry('t-u9', 'grimm', exact), entry(['ornith'], { taskId: 't-u10' })]);
  assert.deepStrictEqual(releaseUnheldNodeClaims('grimm', [], { now: NOW_MS }), []);
});

// --- FF-1: hook in src/heartbeat.js triggers release on idle / task-change ---
const { writeHeartbeatFile } = require('./heartbeat.js');

test('FF-1: lane:idle event triggers releaseOrphanedClaims', () => {
  fs.rmSync(histPath(), { force: true });
  writeInstance('lane-idle', { status: 'working', currentTaskId: 't-o1' });
  writeQueue([claimedEntry('t-o1', 'lane-idle', longAgo)]);
  writeHeartbeatFile(instancesDir, 'lane-idle', 'idle', null, null, null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
  assert.match(fs.readFileSync(histPath(), 'utf8'), /released by lane-idle: not working it \(t-o1\)/);
});

test('FF-1: lane:task-assigned event triggers releaseOrphanedClaims', () => {
  fs.rmSync(histPath(), { force: true });
  writeInstance('lane-w', { status: 'working', currentTaskId: 't-o2' });
  writeQueue([claimedEntry('t-o2', 'lane-w', longAgo)]);
  writeHeartbeatFile(instancesDir, 'lane-w', 'working', null, 't-new', null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
  assert.match(fs.readFileSync(histPath(), 'utf8'), /released by lane-w: not working it \(t-o2\)/);
});

// 2026-12-08: script lanes (worker-tuner, worker-uiconf) took the top entries they can never work and held them until the orphan release.
test('a script lane never takes a dispatch entry; the entry stays unclaimed', () => {
  const e = entry(['ornith', 'haiku', 'node']);
  writeQueue([e]);
  const lookup = (id) => (id === 'worker-uiconf' ? { id, provider: 'script', script: true, taskClasses: ['ui_conformance'] } : null);
  assert.strictEqual(dispatchClaimNext('worker-uiconf', 'ornith', Object.assign(opts(), { laneLookup: lookup })), null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
});

test('a script lane is refused even with no taskClasses list', () => {
  writeQueue([entry(['ornith'])]);
  const lookup = (id) => ({ id, provider: 'script' });
  assert.strictEqual(dispatchClaimNext('worker-tuner', 'ornith', Object.assign(opts(), { laneLookup: lookup })), null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
});

test('an ornith lane with no allowlist takes the same entry', () => {
  const e = entry(['ornith', 'haiku', 'node']);
  writeQueue([e]);
  const lookup = (id) => ({ id, taskClasses: null });
  const got = dispatchClaimNext('worker-3090', 'ornith', Object.assign(opts(), { laneLookup: lookup }));
  assert.ok(got);
  assert.strictEqual(got.taskId, e.taskId);
  assert.strictEqual(readQueue()[0].claimedBy, 'worker-3090');
});

test('a non-cloud lane whose allowlist excludes adhoc is refused; one that includes adhoc is not', () => {
  writeQueue([entry(['ornith'])]);
  const narrow = (id) => ({ id, taskClasses: ['brain_dump_sort'] });
  assert.strictEqual(dispatchClaimNext('worker-x', 'ornith', Object.assign(opts(), { laneLookup: narrow })), null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
  const wide = (id) => ({ id, taskClasses: ['adhoc', 'brain_dump_sort'] });
  assert.ok(dispatchClaimNext('worker-x', 'ornith', Object.assign(opts(), { laneLookup: wide })));
});

test('a cloud lane claims whatever its (ignored) allowlist says', () => {
  writeQueue([entry(['haiku'])]);
  const lookup = (id) => ({ id, provider: 'cloud', cloud: true, taskClasses: ['deep_dive'] });
  assert.ok(dispatchClaimNext('worker-cloud3', 'haiku', Object.assign(opts(), { laneLookup: lookup })));
});

test('an id with no lane (a node) and a lookup that throws are not refused', () => {
  writeQueue([entry(['node'])]);
  assert.ok(dispatchClaimNext('grimm', 'node', Object.assign(opts(), { laneLookup: () => null })));
  writeQueue([entry(['node'])]);
  assert.ok(dispatchClaimNext('grimm', 'node', Object.assign(opts(), { laneLookup: () => { throw new Error('bad registry'); } })));
});

test('cannotWorkDispatch is pure on its inputs', () => {
  const { cannotWorkDispatch } = require('./dispatch-claim');
  assert.strictEqual(cannotWorkDispatch(null), false);
  assert.strictEqual(cannotWorkDispatch({ script: true }), true);
  assert.strictEqual(cannotWorkDispatch({ provider: 'script' }), true);
  assert.strictEqual(cannotWorkDispatch({ provider: 'cloud', taskClasses: [] }), false);
  assert.strictEqual(cannotWorkDispatch({ taskClasses: ['adhoc'] }), false);
  assert.strictEqual(cannotWorkDispatch({ taskClasses: ['ui_conformance'] }), true);
  assert.strictEqual(cannotWorkDispatch({ taskClasses: null }), false);
});

// FF-12 acceptance: a lane scoped away from a project never takes that project's entries (lane scope, FF-1/1c); the next eligible entry is taken.
test('a lane scoped to one project passes over another project\'s entry and the entry stays unclaimed', () => {
  const other = entry(['ornith'], { project: '/r/other' });
  writeQueue([other]);
  const scoped = (id) => ({ id, taskClasses: null, projects: ['/r/mine'] });
  assert.strictEqual(dispatchClaimNext('worker-x', 'ornith', Object.assign(opts(), { laneLookup: scoped })), null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
});

// FF-12: dispatch_claim_tick passes the entries it found not claimable a moment ago as skipTaskIds; they stay for other lanes.
test('skipTaskIds: a skipped entry is passed over unclaimed and the next one is claimed', () => {
  const stuck = entry(['ornith'], { taskId: 't-stuck' });
  const next = entry(['ornith'], { taskId: 't-next' });
  writeQueue([stuck, next]);
  const lookup = (id) => ({ id, taskClasses: null });
  const got = dispatchClaimNext('worker-3090', 'ornith', Object.assign(opts(), { laneLookup: lookup, skipTaskIds: ['t-stuck'] }));
  assert.strictEqual(got.taskId, 't-next');
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
});

// --- FF-40: task_stalled for urgent work a claim pass left behind (temp folders and an injected append only) ---
const stallRecordFile = path.join(tmp, 'task-stalled-announced.json');
const stallPipe = fs.mkdtempSync(path.join(tmp, 'stall-pipe-'));
const stallProjects = [{ label: 'p', repoRoot: path.join(stallPipe, 'repo'), pipelineDir: stallPipe }];
const stallHistory = () => fs.readFileSync(path.join(tmp, 'dispatch-queue-history.log'), 'utf8');
const BELOW = 'passed over: below a task that is not critical or pinned';
const SKIPPED = "passed over: on this lane's skip list";
function stallOpts(sent, extra = {}) {
  return Object.assign(opts(), {
    projects: stallProjects,
    criticalList: [],
    pins: [],
    append: (dir, ev) => { sent.push(ev); },
  }, extra);
}
function resetStall() { fs.rmSync(stallRecordFile, { force: true }); }

test('task_stalled: a critical task left behind while the lane takes other work is announced once', () => {
  resetStall();
  writeHeartbeat('worker-1', fresh);
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-plain' }), entry(['node'], { taskId: 'st-crit' })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: [{ type: 'task', id: 'st-crit' }] }));
  assert.strictEqual(got.taskId, 'st-plain');
  assert.deepStrictEqual(sent, [{ type: 'task_stalled', taskId: 'st-crit', stage: 'unclaimed', reason: BELOW }]);
});

test('task_stalled: a second pass with the same (taskId, reason) announces nothing', () => {
  resetStall();
  const sent = [];
  const crit = [{ type: 'task', id: 'st-crit' }];
  writeQueue([entry(['node'], { taskId: 'st-plain' }), entry(['node'], { taskId: 'st-crit' })]);
  dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: crit }));
  writeQueue([entry(['node'], { taskId: 'st-plain2' }), entry(['node'], { taskId: 'st-crit' })]);
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: crit })).taskId, 'st-plain2');
  assert.strictEqual(sent.length, 1);
});

test('task_stalled: a critical task an idle lane skips is announced with the skip-list reason', () => {
  resetStall();
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-idle' })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: [{ type: 'task', id: 'st-idle' }], skipTaskIds: ['st-idle'] }));
  assert.strictEqual(got, null);
  assert.deepStrictEqual(sent, [{ type: 'task_stalled', taskId: 'st-idle', stage: 'unclaimed', reason: SKIPPED }]);
});

test('task_stalled: a changed reason or a moved task is announced again', () => {
  resetStall();
  writeHeartbeat('worker-9', fresh);
  const sent = [];
  const crit = [{ type: 'task', id: 'st-crit' }];
  writeQueue([entry(['node'], { taskId: 'st-m1' }), entry(['node'], { taskId: 'st-crit' })]);
  dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: crit }));
  assert.strictEqual(sent.length, 1);
  writeQueue([entry(['node'], { taskId: 'st-m2' }), entry(['node'], { taskId: 'st-crit' })]);
  dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: crit, skipTaskIds: ['st-crit'] }));
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[1].reason, SKIPPED);
  writeQueue([entry(['node'], { taskId: 'st-m3' }), entry(['node'], { taskId: 'st-crit', claimedBy: 'worker-9', claimedAt: fresh, takenAt: fresh })]);
  dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: crit }));
  assert.strictEqual(sent.length, 2, 'a claimed task is not left behind');
  writeQueue([entry(['node'], { taskId: 'st-m4' }), entry(['node'], { taskId: 'st-crit' })]);
  dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: crit }));
  assert.strictEqual(sent.length, 3, 'the same task, moved and free again, is announced again');
  assert.strictEqual(sent[2].reason, BELOW);
});

test('task_stalled: a throwing append leaves the claim unchanged, logs the failure and records nothing', () => {
  resetStall();
  const sent = [];
  const crit = [{ type: 'task', id: 'st-f-crit' }];
  writeQueue([entry(['node'], { taskId: 'st-f-plain' }), entry(['node'], { taskId: 'st-f-crit' })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: crit, append: () => { throw new Error('disk full'); } }));
  assert.strictEqual(got.taskId, 'st-f-plain');
  assert.strictEqual(readQueue().find((e) => e.taskId === 'st-f-plain').claimedBy, 'worker-1');
  assert.match(stallHistory(), /task_stalled not written \(st-f-crit\): disk full/);
  writeQueue([entry(['node'], { taskId: 'st-f-next' }), entry(['node'], { taskId: 'st-f-crit' })]);
  dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: crit }));
  assert.strictEqual(sent.length, 1, 'the failed announcement was not recorded, so the next pass announces it');
});

test('task_stalled: an urgent entry taken while another urgent one waits announces nothing', () => {
  resetStall();
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-u1' }), entry(['node'], { taskId: 'st-u2' })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: [{ type: 'task', id: 'st-u1' }, { type: 'task', id: 'st-u2' }] }));
  assert.strictEqual(got.taskId, 'st-u1');
  assert.deepStrictEqual(sent, []);
});

test('task_stalled: a question claimed while a critical task waits announces nothing', () => {
  resetStall();
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'question-st-q1', reason: 'question: a person or chat is waiting' }), entry(['node'], { taskId: 'st-q-crit' })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: [{ type: 'task', id: 'st-q-crit' }] }));
  assert.strictEqual(got.taskId, 'question-st-q1');
  assert.deepStrictEqual(sent, []);
});

test('task_stalled: premium priority alone announces nothing', () => {
  resetStall();
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-p-plain' }), entry(['node'], { taskId: 'st-p', reason: 'premium priority' })]);
  assert.strictEqual(dispatchClaimNext('worker-1', 'node', stallOpts(sent)).taskId, 'st-p-plain');
  assert.deepStrictEqual(sent, []);
});

test('task_stalled: an unreadable critical list leaves the claim unchanged and announces nothing', () => {
  resetStall();
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-x-plain' }), entry(['node'], { taskId: 'st-x-crit' })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: () => { throw new Error('unreadable'); } }));
  assert.strictEqual(got.taskId, 'st-x-plain');
  assert.deepStrictEqual(sent, []);
});

test('urgentOnly: a pinned or critical entry is taken past an ordinary one; with none waiting nothing is claimed', () => {
  const plain = entry(['ornith'], { taskId: 'plain' });
  const pinned = entry(['ornith'], { taskId: 'pinned' });
  const slot = entry(['ornith'], { taskId: 'slot', reason: 'score 1; critical slot' });
  const o = { ...opts(), urgentOnly: true, criticalList: [], pins: [{ id: 'pinned' }], append: () => {} };
  for (const w of ['w1', 'w2']) writeHeartbeat(w, fresh);   // live claimants: their entries are not taken over
  writeQueue([plain, pinned, slot]);
  assert.strictEqual(dispatchClaimNext('w1', 'ornith', o).taskId, 'pinned');
  assert.strictEqual(dispatchClaimNext('w2', 'ornith', o).taskId, 'slot');
  assert.strictEqual(dispatchClaimNext('w3', 'ornith', o), null);
  assert.strictEqual(readQueue().find((e) => e.taskId === 'plain').claimedBy, undefined);
  writeQueue([plain, pinned]);
  assert.strictEqual(dispatchClaimNext('w4', 'ornith', { ...o, skipTaskIds: ['pinned'] }), null);
  assert.strictEqual(dispatchClaimNext('w5', 'ornith', { ...o, urgentOnly: false }).taskId, 'plain');
});

// Skip reasons: a node claim passes over a task on purpose (pinned, leased or held); the owner decides whether it is stalled. Injected append, temp folders only.
function writeStallRecordFor(taskId, fields) {
  fs.mkdirSync(path.join(stallPipe, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(stallPipe, 'queue', 'pending', `${taskId}.json`), JSON.stringify(Object.assign({ taskId }, fields)));
}

test('task_stalled: a node claim passing over an urgent task pinned to another live worker announces nothing', () => {
  resetStall();
  writeHeartbeat('worker-1', fresh);
  writeHeartbeat('worker-cloud4', fresh);
  writeStallRecordFor('st-pin-a', { pinnedWorker: 'worker-cloud4' });
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-pin-a', project: stallPipe }), entry(['node'], { taskId: 'st-pin-plain', project: stallPipe })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: [{ type: 'task', id: 'st-pin-a' }], skipTaskIds: ['st-pin-a'], skipTaskReasons: new Map([['st-pin-a', 'pinned']]) }));
  assert.strictEqual(got.taskId, 'st-pin-plain');
  assert.deepStrictEqual(sent, []);
});

test('task_stalled: an urgent task held by a node that is still working on it announces nothing', () => {
  resetStall();
  writeHeartbeat('worker-1', fresh);
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-held-a', project: stallPipe }), entry(['node'], { taskId: 'st-held-plain', project: stallPipe })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: [{ type: 'task', id: 'st-held-a' }], skipTaskIds: ['st-held-a'], skipTaskReasons: new Map([['st-held-a', 'held']]) }));
  assert.strictEqual(got.taskId, 'st-held-plain');
  assert.deepStrictEqual(sent, []);
});

test('task_stalled: an urgent task no live lane or node can take is still announced with the skip-list reason', () => {
  resetStall();
  writeStallRecordFor('st-gone-a', { pinnedWorker: 'worker-gone' });
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-gone-a', project: stallPipe })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: [{ type: 'task', id: 'st-gone-a' }], skipTaskIds: ['st-gone-a'], skipTaskReasons: new Map([['st-gone-a', 'pinned']]) }));
  assert.strictEqual(got, null);
  assert.deepStrictEqual(sent, [{ type: 'task_stalled', taskId: 'st-gone-a', stage: 'unclaimed', reason: SKIPPED }]);
});

// Skip-reason stall handling: a task skipped as pinned, leased or held is not announced while its owner is live.
test('task_stalled: an urgent task held by a node that is still working on it announces nothing', () => {
  resetStall();
  writeHeartbeat('worker-1', fresh);
  const sent = [];
  writeQueue([entry(['node'], { taskId: 'st-held-plain' }), entry(['node'], { taskId: 'st-held' })]);
  const got = dispatchClaimNext('worker-1', 'node', stallOpts(sent, { criticalList: [{ type: 'task', id: 'st-held' }], skipTaskIds: ['st-held'], skipTaskReasons: new Map([['st-held', 'held']]) }));
  assert.strictEqual(got.taskId, 'st-held-plain');
  assert.deepStrictEqual(sent, []);
});


// --- host-pause guard (rx580 FF-3): the lane guard in dispatchClaimNext ---
test('host-pause guard: a lane with no node is never host-paused and claims even when hostPause would say paused', () => {
  writeQueue([entry(['node'], { taskId: 'hp-no-node' })]);
  let calls = 0;
  const got = dispatchClaimNext('worker-hp1', 'node', { ...opts(), laneLookup: () => ({}), hostPause: () => { calls += 1; return { node: 'x' }; } });
  assert.strictEqual(got && got.taskId, 'hp-no-node');
  assert.strictEqual(calls, 0);
});

test('host-pause guard: a lane with a node claims when that node is not paused', () => {
  writeQueue([entry(['node'], { taskId: 'hp-free' })]);
  let asked = null;
  const got = dispatchClaimNext('worker-hp2', 'node', { ...opts(), laneLookup: () => ({ node: 'n1' }), hostPause: (id) => { asked = id; return null; } });
  assert.strictEqual(got && got.taskId, 'hp-free');
  assert.strictEqual(asked, 'n1');
});

test('host-pause guard: a lane whose node is paused claims nothing and the queue is untouched', () => {
  writeQueue([entry(['node'], { taskId: 'hp-paused' })]);
  const got = dispatchClaimNext('worker-hp3', 'node', { ...opts(), laneLookup: () => ({ node: 'n1' }), hostPause: () => ({ node: 'n1' }) });
  assert.strictEqual(got, null);
  assert.strictEqual(readQueue()[0].claimedBy, undefined);
});

test('host-pause guard: no lane at all is not host-paused', () => {
  writeQueue([entry(['node'], { taskId: 'hp-nolane' })]);
  let calls = 0;
  const got = dispatchClaimNext('worker-hp4', 'node', { ...opts(), laneLookup: () => undefined, hostPause: () => { calls += 1; return { node: 'x' }; } });
  assert.strictEqual(got && got.taskId, 'hp-nolane');
  assert.strictEqual(calls, 0);
});
