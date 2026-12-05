'use strict';

// Dispatch-queue mode of claimNext (FF-4/4a 5a, laneType 'node'). Uses node:test; no timers.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('claimNext with dispatchQueue on an empty queue returns null and leaves the queue unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-dispatch-'));
  const queueFile = path.join(dir, 'dispatch-queue.json');
  fs.writeFileSync(queueFile, '[]');
  const prev = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = queueFile;
  try {
    const { claimNext } = require('./node-claim.js');
    const out = claimNext({ nodeId: 'node-test', dispatchQueue: true, pipelineDirs: [], env: process.env, now: Date.now() });
    assert.equal(out, null);
    assert.equal(fs.readFileSync(queueFile, 'utf8'), '[]');
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE;
    else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- FF-8: dispatch mode hands the node the real record, its repo and a leasedTo stamp ---

const crypto = require('crypto');
const { listLeases } = require('./lease-ledger.js');
const { writeQueue, readQueue } = require('./dispatch-queue-store.js');

function world(entries, records = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-dispatch2-'));
  const pipe = path.join(root, 'pipe');
  for (const q of ['pending', 'adhoc']) fs.mkdirSync(path.join(pipe, 'queue', q), { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  const nowMs = Date.now();
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ 'node-a': { id: 'node-a', lastSeen: new Date(nowMs).toISOString() }, 'node-b': { id: 'node-b', lastSeen: new Date(nowMs).toISOString() } }));
  const env = { AGENT_MANAGER_NODES_DIR: nodesDir, AGENT_MANAGER_PIPELINE_DIR: pipe };
  for (const [id, fields] of Object.entries(records)) fs.writeFileSync(path.join(pipe, 'queue', fields.__queue || 'pending', `${id}.json`), JSON.stringify({ id, title: id, ...fields, __queue: undefined }));
  const prev = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(root, 'dispatch-queue.json');
  writeQueue(entries.map((id) => ({ id: crypto.randomUUID(), taskId: id, project: pipe, laneTypes: ['node'], size: 'normal', reason: 'r' })));
  const restore = () => { if (prev === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prev; };
  return { root, pipe, env, nowMs, restore, rec: (id, q = 'pending') => JSON.parse(fs.readFileSync(path.join(pipe, 'queue', q, `${id}.json`), 'utf8')) };
}
const REMOTE = () => 'https://example.invalid/repo.git';
const claim = (w, extra = {}) => require('./node-claim.js').claimNext({ nodeId: 'node-a', claimant: 'node-a', dispatchQueue: true, pipelineDirs: [w.pipe], env: w.env, now: w.nowMs, readRemote: REMOTE, requireRemote: true, ...extra });

test('the first eligible entry gives the record, the repo and a leasedTo stamp, the entry is claimed by the node, and no lease row appears', () => {
  const w = world(['t1', 't2'], { t1: { dependsOn: [] }, t2: {} });
  try {
    const got = claim(w);
    assert.equal(got.task.id, 't1');
    assert.equal(got.task.leasedTo, 'node-a');
    assert.equal('dependsOn' in got.task, false);
    assert.deepEqual(got.task.dependsOnResolved.ids, []);
    assert.equal(got.lease, null);
    assert.deepEqual(got.repo, { root: w.pipe, remoteUrl: 'https://example.invalid/repo.git' });
    assert.equal(got.dispatch, true);
    assert.equal(w.rec('t1').leasedTo, 'node-a');
    assert.equal(readQueue().find((e) => e.taskId === 't1').claimedBy, 'node-a');
    assert.equal(listLeases(w.env).length, 0);
  } finally { w.restore(); }
});

test('two claimants never get the same entry', () => {
  const w = world(['t1', 't2'], { t1: {}, t2: {} });
  try {
    assert.equal(claim(w).task.id, 't1');
    assert.equal(claim(w, { nodeId: 'node-b', claimant: 'node-b' }).task.id, 't2');
    assert.equal(claim(w, { nodeId: 'node-b', claimant: 'node-b' }), null);
  } finally { w.restore(); }
});

for (const [name, records, extra, reason] of [
  ['a missing record', { t2: {} }, {}, 'record-missing'],
  ['a repo with no remote', { t1: {}, t2: {} }, { readRemote: (dir) => null }, 'no-remote'],
  ['an unmerged dependency', { t1: { dependsOn: ['no-such-dep'] }, t2: {} }, {}, 'dependency-not-merged'],
  ['a task the node already holds', { t1: {}, t2: {} }, { held: ['t1'] }, 'node-holds-it'],
  ['a record leased to another node', { t1: { leasedTo: 'node-b' }, t2: {} }, {}, 'leased-to-another-node'],
]) {
  test(`${name}: the entry goes back to the queue and the next one is tried`, () => {
    const w = world(['t1', 't2'], records);
    try {
      const skipped = [];
      const got = claim(w, { skipped, ...extra });
      if (name === 'a repo with no remote') {
        assert.equal(got, null);
      } else {
        assert.equal(got.task.id, 't2');
        assert.equal(readQueue().find((e) => e.taskId === 't2').claimedBy, 'node-a');
      }
      assert.equal(readQueue().find((e) => e.taskId === 't1').claimedBy, undefined, 'the unusable entry is given back');
      assert.equal(skipped[0].reason, reason);
      assert.equal(skipped[0].taskId, 't1');
    } finally { w.restore(); }
  });
}

test('unusable entries up to the per-call limit answer null and every one is given back', () => {
  const { MAX_DISPATCH_TRIES } = require('./node-claim.js');
  const ids = Array.from({ length: 5 }, (_, i) => `bad-${i}`);
  const w = world(ids, {});
  try {
    assert.equal(claim(w), null);
    assert.deepEqual(readQueue().map((e) => e.claimedBy), ids.map(() => undefined));
    assert.ok(MAX_DISPATCH_TRIES >= 5);
  } finally { w.restore(); }
});

test('only MAX_DISPATCH_TRIES entries are tried per call: a usable entry beyond them is left unclaimed', () => {
  const { MAX_DISPATCH_TRIES } = require('./node-claim.js');
  const ids = Array.from({ length: MAX_DISPATCH_TRIES }, (_, i) => `bad-${i}`).concat(['good']);
  const w = world(ids, { good: {} });
  try {
    assert.equal(claim(w), null);
    const q = readQueue();
    assert.equal(q.length, MAX_DISPATCH_TRIES + 1);
    assert.deepEqual(q.map((e) => e.claimedBy), ids.map(() => undefined));
  } finally { w.restore(); }
});

test('the record is found in a later pipeline directory and in queue/adhoc', () => {
  const w = world(['t9'], { t9: { __queue: 'adhoc' } });
  try {
    const got = claim(w, { pipelineDirs: ['/nonexistent-dir', w.pipe] });
    assert.equal(got.task.id, 't9');
    assert.equal(got.repo.root, w.pipe);
  } finally { w.restore(); }
});

test('without dispatchQueue the lease path is unchanged: the same task is leased, stamped and has a lease row', () => {
  const w = world([], { t1: {} });
  try {
    const got = require('./node-claim.js').claimNext({ nodeId: 'node-a', claimant: 'node-a', pipelineDirs: [w.pipe], env: w.env, now: w.nowMs, readRemote: REMOTE, requireRemote: true });
    assert.equal(got.task.id, 't1');
    assert.ok(got.lease);
    assert.equal(listLeases(w.env).length, 1);
  } finally { w.restore(); }
});
