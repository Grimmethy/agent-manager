'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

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

const PAST_CAP = () => ({ draftAttempts: [{ implement: {} }, { implement: {} }, { implement: {} }] });

test('an unusable entry does not use up a try: 40 past-cap entries then a usable one lends the 41st', () => {
  const ids = Array.from({ length: 40 }, (_, i) => `capped-${i}`).concat(['good']);
  const recs = Object.fromEntries(ids.slice(0, 40).map((id) => [id, PAST_CAP()]));
  recs.good = {};
  const w = world(ids, recs);
  w.env.AGENT_MANAGER_NODE_CLOUD_ONLY = 'node-a';
  try {
    const skipped = [];
    const got = claim(w, { skipped });
    assert.equal(got.task.id, 'good');
    assert.equal(skipped.length, 40);
    assert.ok(skipped.every((s) => s.reason === 'past-cloud-pass-cap'));
    assert.equal(readQueue().find((e) => e.taskId === 'good').claimedBy, 'node-a');
    assert.equal(readQueue().filter((e) => e.claimedBy !== undefined).length, 1);
  } finally { w.restore(); }
});

test('a task pinned to the claimant past the cloud pass cap is lent after 40 capped entries', () => {
  const ids = Array.from({ length: 40 }, (_, i) => `capped-${i}`).concat(['pinned']);
  const recs = Object.fromEntries(ids.slice(0, 40).map((id) => [id, PAST_CAP()]));
  recs.pinned = { ...PAST_CAP(), pinnedWorker: 'node-a' };
  const w = world(ids, recs);
  w.env.AGENT_MANAGER_NODE_CLOUD_ONLY = 'node-a';
  try {
    const skipped = [];
    const got = claim(w, { skipped });
    assert.equal(got.task.id, 'pinned');
    assert.equal(skipped.length, 40);
  } finally { w.restore(); }
});

test('all entries unusable returns null, leaves the queue file unchanged and no entry leased to node-a', () => {
  const w = world(['capped-a', 'capped-b', 'missing'], { 'capped-a': PAST_CAP(), 'capped-b': PAST_CAP() });
  w.env.AGENT_MANAGER_NODE_CLOUD_ONLY = 'node-a';
  try {
    const queueFile = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
    const before = fs.readFileSync(queueFile, 'utf8');
    const skipped = [];
    assert.equal(claim(w, { skipped }), null);
    assert.equal(fs.readFileSync(queueFile, 'utf8'), before);
    const counts = {};
    for (const s of skipped) counts[s.reason] = (counts[s.reason] || 0) + 1;
    assert.deepEqual(counts, { 'past-cloud-pass-cap': 2, 'record-missing': 1 });
    assert.equal(w.rec('capped-a').leasedTo, undefined);
    assert.equal(w.rec('capped-b').leasedTo, undefined);
  } finally { w.restore(); }
});

test('a usable first entry: the record reader is called for the first entry only, not for the 3,000 entries behind it', () => {
  const ids = Array.from({ length: 3001 }, (_, i) => `q-${i}`);
  const w = world(ids, { 'q-0': {} });
  const file0 = path.join(w.pipe, 'queue', 'pending', 'q-0.json');
  const reads = [];
  const lookup = (taskId) => {
    reads.push(taskId);
    return taskId === 'q-0' ? { pipelineDir: w.pipe, file: file0, record: JSON.parse(fs.readFileSync(file0, 'utf8')) } : null;
  };
  try {
    const got = claim(w, { recordLookup: lookup });
    assert.equal(got.task.id, 'q-0');
    assert.deepEqual(reads, ['q-0']);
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

// --- FF-8b: the dispatch queue orders the work; it does not widen what a node may take (the lease path's node rules apply) ---

const { lendLease } = require('./lease-ledger.js');
const withEnv = (w, extra) => ({ ...w.env, ...extra });
const MANUAL = { source: 'manual', domain: 'adhoc' };

for (const [name, records, envExtra, extra, reason] of [
  ['a task pinned to another worker', { t1: { pinnedWorker: 'worker-3090' }, t2: {} }, {}, {}, 'pinned-to-another-worker'],
  ['a premium task while premium is skipped', { t1: { premiumPriority: true }, t2: {} }, { AGENT_MANAGER_NODE_SKIP_PREMIUM: 'on' }, {}, 'premium-skipped'],
  ['a task a node reported blocked twice', { t1: { history: [{ stage: 'node-blocked node-a' }, { stage: 'node-blocked node-a' }] }, t2: {} }, {}, {}, 'node-blocked-twice'],
  ['a task of a class the node does not take', { t1: { taskClass: 'heavy' }, t2: { taskClass: 'light' } }, {}, { classes: ['light'] }, 'class-not-offered'],
]) {
  test(`${name}: skipped and given back, the next entry is taken`, () => {
    const w = world(['t1', 't2'], records);
    try {
      const skipped = [];
      const got = claim(w, { env: withEnv(w, envExtra), skipped, ...extra });
      assert.equal(got.task.id, 't2');
      assert.equal(skipped[0].reason, reason);
      assert.equal(readQueue().find((e) => e.taskId === 't1').claimedBy, undefined);
    } finally { w.restore(); }
  });
}

test('a task of one node that is not a class filter hit is taken when classes is not given', () => {
  const w = world(['t1'], { t1: { taskClass: 'heavy' } });
  try { assert.equal(claim(w).task.id, 't1'); } finally { w.restore(); }
});

test('in a filtered pipeline dir only manual adhoc work is taken: other sources, stacked pieces, other domains and another repo are skipped; settings widen it', () => {
  const records = { good: { ...MANUAL }, derived: { ...MANUAL, source: 'derived_task' }, stacked: { ...MANUAL, stacked: { branch: 'b1' } }, wrongdomain: { ...MANUAL, domain: 'video' }, elsewhere: { ...MANUAL, generatedForRepoRoot: '/some/other/repo' } };
  const order = ['derived', 'stacked', 'wrongdomain', 'elsewhere', 'good'];
  const w = world(order, records);
  try {
    const filteredEnv = withEnv(w, { AGENT_MANAGER_NODE_FILTERED_DIRS: w.pipe });
    const skipped = [];
    const got = claim(w, { env: filteredEnv, skipped });
    assert.equal(got.task.id, 'good');
    assert.deepEqual(skipped.map((s) => s.reason), ['not-eligible-for-node', 'not-eligible-for-node', 'not-eligible-for-node', 'not-eligible-for-node']);
    assert.deepEqual(readQueue().filter((e) => e.claimedBy === undefined).map((e) => e.taskId), ['derived', 'stacked', 'wrongdomain', 'elsewhere']);
  } finally { w.restore(); }
  const w2 = world(['derived', 'stacked'], { derived: { ...MANUAL, source: 'derived_task' }, stacked: { ...MANUAL, stacked: { branch: 'b1' } } });
  try {
    const widened = withEnv(w2, { AGENT_MANAGER_NODE_FILTERED_DIRS: w2.pipe, AGENT_MANAGER_NODE_FILTER_SOURCES: 'manual,derived_task', AGENT_MANAGER_NODE_ALLOW_STACKED: 'true' });
    assert.equal(claim(w2, { env: widened }).task.id, 'derived');
    assert.equal(claim(w2, { env: widened, nodeId: 'node-b', claimant: 'node-b' }).task.id, 'stacked');
  } finally { w2.restore(); }
});

test('the same records in a dir that is not filtered are taken whatever their source', () => {
  const w = world(['derived'], { derived: { ...MANUAL, source: 'derived_task' } });
  try { assert.equal(claim(w).task.id, 'derived'); } finally { w.restore(); }
});

test('a stacked piece whose branch another node holds under a live lease is skipped (hub-blocked)', () => {
  const w = world(['piece', 'other'], { piece: { stacked: { branch: 'hub-1' } }, other: { stacked: { branch: 'hub-1' }, leasedTo: 'node-b' }, plain: {} });
  try {
    lendLease('other', 'node-b', { env: w.env, now: w.nowMs, ttlMs: 3600000 });
    const skipped = [];
    const got = claim(w, { skipped });
    assert.equal(skipped[0].reason, 'hub-blocked');
    assert.equal(skipped[0].taskId, 'piece');
    assert.notEqual(got && got.task.id, 'piece');
  } finally { w.restore(); }
});

test('boundaries: a task pinned to this node, a premium task without the knob, a task blocked once, an allowed domain and a lease of this node on the same branch are all taken', () => {
  const w1 = world(['p'], { p: { pinnedWorker: 'node-a' } });
  try { assert.equal(claim(w1).task.id, 'p'); } finally { w1.restore(); }
  const w2 = world(['p'], { p: { premiumPriority: true } });
  try { assert.equal(claim(w2).task.id, 'p'); } finally { w2.restore(); }
  const w3 = world(['p'], { p: { history: [{ stage: 'node-blocked node-a' }] } });
  try { assert.equal(claim(w3).task.id, 'p'); } finally { w3.restore(); }
  const w4 = world(['p'], { p: { ...MANUAL, domain: 'video' } });
  try { assert.equal(claim(w4, { env: withEnv(w4, { AGENT_MANAGER_NODE_FILTERED_DIRS: w4.pipe, AGENT_MANAGER_NODE_FILTER_DOMAINS: 'adhoc,video' }) }).task.id, 'p'); } finally { w4.restore(); }
  const w5 = world(['piece', 'mine'], { piece: { stacked: { branch: 'hub-2' } }, mine: { stacked: { branch: 'hub-2' }, leasedTo: 'node-a' } });
  try {
    lendLease('mine', 'node-a', { env: w5.env, now: w5.nowMs, ttlMs: 3600000 });
    assert.equal(claim(w5).task.id, 'piece');
  } finally { w5.restore(); }
});

test('a stale-claimed entry before a usable one: the claim gives the stale entry back once and returns the usable entry', () => {
  const w = world(['stale', 't2'], { stale: {}, t2: {} });
  try {
    const q = readQueue().map((e) => (e.taskId === 'stale' ? { ...e, claimedBy: 'node-gone', claimedAt: new Date(0).toISOString() } : e));
    writeQueue(q);
    const got = claim(w);
    assert.equal(got.task.id, 't2');
    assert.equal(readQueue().find((e) => e.taskId === 't2').claimedBy, 'node-a');
    assert.equal(readQueue().find((e) => e.taskId === 'stale').claimedBy, undefined, 'the stale entry is given back');
  } finally { w.restore(); }
});

test('when the tries run out no entry stays claimed by the node', () => {
  const { MAX_DISPATCH_TRIES } = require('./node-claim.js');
  const staleIds = Array.from({ length: MAX_DISPATCH_TRIES + 1 }, (_, i) => `stale-${i}`);
  const w = world(staleIds.concat(['good']), { good: {} });
  try {
    const q = readQueue().map((e) => (e.taskId === 'good' ? e : { ...e, claimedBy: 'node-gone', claimedAt: new Date(0).toISOString() }));
    writeQueue(q);
    assert.equal(claim(w), null);
    assert.equal(readQueue().filter((e) => e.claimedBy === 'node-a').length, 0);
  } finally { w.restore(); }
});

test('held tasks are passed over without costing a try: a usable entry behind more than the per-call limit of held ones is still taken', () => {
  const { MAX_DISPATCH_TRIES } = require('./node-claim.js');
  const heldIds = Array.from({ length: MAX_DISPATCH_TRIES + 5 }, (_, i) => `held-${i}`);
  const w = world(heldIds.concat(['good']), { good: {} });
  try {
    const got = claim(w, { held: heldIds });
    assert.equal(got.task.id, 'good');
    assert.deepEqual(readQueue().filter((e) => e.claimedBy).map((e) => e.taskId), ['good']);
  } finally { w.restore(); }
});

test('a task the node already holds is passed over without being claimed (no skip is recorded: the entry never leaves the queue) and the next entry is taken', () => {
  const w = world(['t1', 't2'], { t1: {}, t2: {} });
  try {
    const skipped = [];
    const got = claim(w, { skipped, held: ['t1'] });
    assert.equal(got.task.id, 't2');
    assert.deepEqual(skipped, []);
    assert.equal(readQueue().find((e) => e.taskId === 't1').claimedBy, undefined);
  } finally { w.restore(); }
});

test('a record that names its repo (generatedForRepoRoot) gets that repo\'s remote, so a project whose pipeline dir is not a git repo is claimable', () => {
  const named = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-other-'));
  const w = world(['t1'], { t1: { generatedForRepoRoot: named } });
  try {
    const asked = [];
    const got = claim(w, { readRemote: (dir) => { asked.push(dir); return dir === named ? 'https://example.invalid/other.git' : null; } });
    assert.equal(got.task.id, 't1');
    assert.deepEqual(asked, [named]);
    assert.deepEqual(got.repo, { root: named, remoteUrl: 'https://example.invalid/other.git' });
  } finally { w.restore(); }
});

test('a stored repo folder that does not exist here is ignored: the task is lent with the pipeline repo and its remote', () => {
  const w = world(['t1'], { t1: { generatedForRepoRoot: path.join(os.tmpdir(), 'nc-missing-' + crypto.randomUUID()) } });
  try {
    const got = claim(w, { readRemote: (dir) => (dir === w.pipe ? 'https://example.invalid/pipe.git' : null) });
    assert.equal(got.task.id, 't1');
    assert.deepEqual(got.repo, { root: w.pipe, remoteUrl: 'https://example.invalid/pipe.git' });
  } finally { w.restore(); }
});

test('a stored repo folder that does not exist here and a pipeline repo with no remote: the task is skipped as no-remote', () => {
  const w = world(['t1'], { t1: { generatedForRepoRoot: path.join(os.tmpdir(), 'nc-missing-' + crypto.randomUUID()) } });
  try {
    const skipped = [];
    assert.equal(claim(w, { skipped, readRemote: () => null }), null);
    assert.equal(skipped[0].reason, 'no-remote');
  } finally { w.restore(); }
});

test('without generatedForRepoRoot the pipeline dir is still the repo, and a named repo with no remote is still no-remote', () => {
  const w = world(['t1'], { t1: { generatedForRepoRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'nc-named-')) } });
  try {
    const skipped = [];
    assert.equal(claim(w, { skipped, readRemote: (dir) => (dir === w.pipe ? 'https://example.invalid/pipe.git' : null) }), null);
    assert.equal(skipped[0].reason, 'no-remote');
  } finally { w.restore(); }
  const w2 = world(['t1'], { t1: {} });
  try {
    const got = claim(w2, { readRemote: (dir) => (dir === w2.pipe ? 'https://example.invalid/pipe.git' : null) });
    assert.deepEqual(got.repo, { root: w2.pipe, remoteUrl: 'https://example.invalid/pipe.git' });
  } finally { w2.restore(); }
});

test('a blank generatedForRepoRoot counts as no name: the pipeline dir is the repo', () => {
  const w = world(['t1'], { t1: { generatedForRepoRoot: '   ' } });
  try {
    const got = claim(w, { readRemote: (dir) => (dir === w.pipe ? 'https://example.invalid/pipe.git' : null) });
    assert.deepEqual(got.repo, { root: w.pipe, remoteUrl: 'https://example.invalid/pipe.git' });
  } finally { w.restore(); }
});

test('a question is never offered to a node from the dispatch queue: given back, the next entry is taken', () => {
  const w = world(['q1', 't2'], { q1: { source: 'role_question' }, t2: {} });
  try {
    const skipped = [];
    const got = claim(w, { skipped });
    assert.equal(got.task.id, 't2');
    assert.equal(skipped[0].reason, 'question-stays-on-primary');
    assert.equal(readQueue().find((e) => e.taskId === 'q1').claimedBy, undefined);
    assert.equal(w.rec('q1').leasedTo, undefined);
  } finally { w.restore(); }
});

test('a question is never leased to a node, even when stamped for it: the next task is taken', () => {
  const w = world([], { q1: { source: 'role_question', pinnedWorker: 'node-a' }, t2: {} });
  try {
    const skipped = [];
    const got = claim(w, { dispatchQueue: false, skipped });
    assert.equal(got.task.id, 't2');
    assert.ok(skipped.some((s) => s.taskId === 'q1' && s.reason === 'question-stays-on-primary'));
    assert.equal(w.rec('q1').leasedTo, undefined);
    assert.deepEqual(listLeases(w.env).map((l) => l.taskId), ['t2']);
  } finally { w.restore(); }
});

// --- cloud pass cap on the dispatch branch: a node whose lanes are all cloud is not lent a task past the cap ---

const AT_CAP = { draftAttempts: [{ implement: {} }, { implement: {} }, { implement: {} }] };

test('cloud-only node: a task at the cloud pass cap is skipped with past-cloud-pass-cap and the next entry is lent', () => {
  const w = world(['t1', 't2'], { t1: AT_CAP, t2: { draftAttempts: [{ implement: {} }] } });
  w.env.AGENT_MANAGER_NODE_CLOUD_ONLY = 'node-a';
  try {
    const skipped = [];
    const got = claim(w, { skipped });
    assert.equal(got.task.id, 't2');
    assert.deepEqual(skipped, [{ taskId: 't1', reason: 'past-cloud-pass-cap' }]);
  } finally { w.restore(); }
});

test('cloud-only node: a task below the cloud pass cap is lent', () => {
  const w = world(['t1'], { t1: { draftAttempts: [{ implement: {} }, { implement: {} }] } });
  w.env.AGENT_MANAGER_NODE_CLOUD_ONLY = 'node-a';
  try {
    assert.equal(claim(w).task.id, 't1');
  } finally { w.restore(); }
});

test('cloud-only node with the cap switched off: a task at the cap is lent as today', () => {
  const w = world(['t1'], { t1: AT_CAP });
  w.env.AGENT_MANAGER_NODE_CLOUD_ONLY = 'node-a';
  w.env.AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES = 'off';
  try {
    assert.equal(claim(w).task.id, 't1');
  } finally { w.restore(); }
});

test('cloud-only node: a task stamped for it (carry) is lent even at the cloud pass cap', () => {
  const w = world(['t1'], { t1: { ...AT_CAP, pinnedWorker: 'node-a' } });
  w.env.AGENT_MANAGER_NODE_CLOUD_ONLY = 'node-a';
  try {
    assert.equal(claim(w).task.id, 't1');
  } finally { w.restore(); }
});
