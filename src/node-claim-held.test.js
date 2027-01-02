'use strict';
require('./test-tmp-cleanup');

// A task on hold is never handed to a node, so a node never keeps a hold that was released here.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeQueue } = require('./dispatch-queue-store.js');
const { listLeases } = require('./lease-ledger.js');
const { claimNext, claimNamed, MAX_DISPATCH_TRIES } = require('./node-claim.js');
const { lendTask } = require('./lend-task.js');

const hold = (id, active = true) => ({ id, active, reason: 'wait', owner: 'someone', setAt: new Date().toISOString(), skipCount: 0 });

function world(records, { queued = Object.keys(records) } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-held-'));
  const pipe = path.join(root, 'pipe');
  for (const q of ['pending', 'adhoc']) fs.mkdirSync(path.join(pipe, 'queue', q), { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  const now = Date.now();
  const seen = new Date(now).toISOString();
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ 'node-a': { id: 'node-a', lastSeen: seen }, 'node-b': { id: 'node-b', lastSeen: seen } }));
  const env = { AGENT_MANAGER_NODES_DIR: nodesDir, AGENT_MANAGER_PIPELINE_DIR: pipe };
  const file = (id) => path.join(pipe, 'queue', 'pending', `${id}.json`);
  const rec = (id) => JSON.parse(fs.readFileSync(file(id), 'utf8'));
  const write = (id, fields) => fs.writeFileSync(file(id), JSON.stringify({ id, title: id, ...fields }));
  for (const [id, fields] of Object.entries(records)) write(id, fields);
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(root, 'dispatch-queue.json');
  writeQueue(queued.map((id) => ({ id: require('crypto').randomUUID(), project: pipe, reason: 'r', size: 'normal', taskId: id, laneTypes: ['node'] })));
  const base = { pipelineDirs: [pipe], env, now, readRemote: () => 'https://example.invalid/r.git', requireRemote: true };
  const claim = (node = 'node-a', extra = {}) => claimNext({ nodeId: node, claimant: node, dispatchQueue: true, ...base, ...extra });
  const named = (id, node = 'node-a', extra = {}) => claimNamed({ taskId: id, nodeId: node, claimant: node, ...base, ...extra });
  const release = (id) => write(id, { ...rec(id), hold: { ...rec(id).hold, active: false } });
  const place = (id) => write(id, { ...rec(id), hold: hold(id) });
  const lent = () => listLeases(env).filter((l) => l.state === 'lent');
  return { env, pipe, claim, named, rec, release, place, lent };
}

test('dispatch queue: a held task is offered to no node, and is offered without the hold after the release', () => {
  const w = world({ t1: { hold: hold('t1') } });
  const skipped = [];
  assert.equal(w.claim('node-a', { skipped }), null);
  assert.equal(w.claim('node-b'), null);
  assert.deepEqual(skipped.map((s) => s.reason), ['on-hold']);
  assert.equal(w.rec('t1').leasedTo, undefined);
  w.release('t1');
  const got = w.claim('node-a');
  assert.equal(got.task.id, 't1');
  assert.equal(got.task.hold.active, false);
});

test('dispatch queue: a free task behind many held ones is still handed out (a held one uses up no claim try)', () => {
  const held = Object.fromEntries(Array.from({ length: MAX_DISPATCH_TRIES + 2 }, (_, i) => [`h${i}`, { hold: hold(`h${i}`) }]));
  const w = world({ ...held, t2: {} });
  assert.equal(w.claim().task.id, 't2');
});

test('a named pull refuses a held task and writes nothing', () => {
  const w = world({ t1: { hold: hold('t1') } });
  let asked = 0;
  const got = w.named('t1', 'node-a', { readRemote: () => { asked += 1; return 'https://example.invalid/r.git'; } });
  assert.equal(asked, 0); // refused on the record alone, before any lease
  assert.equal(got.task, null);
  assert.equal(got.reason, 'on-hold');
  assert.equal(w.lent().length, 0);
  assert.equal(w.rec('t1').leasedTo, undefined);
});

test('a task stamped for the node is not offered while held, and is after the release', () => {
  const w = world({ t1: { pinnedWorker: 'node-a', hold: hold('t1') } }, { queued: [] });
  const extra = { offerStamped: true, held: ['t1'] };
  assert.equal(w.claim('node-a', extra), null);
  assert.equal(w.lent().length, 0);
  w.release('t1');
  assert.equal(w.claim('node-a', extra).task.id, 't1');
});

test('a hold that names another task does not count', () => {
  const w = world({ t1: { hold: hold('another') } });
  assert.equal(w.claim().task.id, 't1');
});

test('a hold placed while the claim is being answered stops it: no stamp, no claim left behind', () => {
  for (const kind of ['dispatch', 'named', 'lease']) {
    const w = world({ t1: {} });
    const readRemote = () => { w.place('t1'); return 'https://example.invalid/r.git'; };
    const got = kind === 'named' ? w.named('t1', 'node-a', { readRemote }) : w.claim('node-a', { readRemote, dispatchQueue: kind === 'dispatch' });
    assert.equal(got && got.task, null, kind);
    assert.equal(w.rec('t1').leasedTo, undefined, kind);
    assert.equal(w.rec('t1').hold.active, true, kind);
    assert.equal(w.lent().length, 0, kind);
    w.release('t1');
    const after = kind === 'named' ? w.named('t1') : w.claim('node-b', { dispatchQueue: kind === 'dispatch' });
    assert.equal(after.task.id, 't1', kind);
  }
});

test('claimed, then held and released here: the node copy has no hold and no second node gets the task', () => {
  const w = world({ t1: {} });
  const got = w.claim('node-a');
  assert.equal(got.task.hold, undefined);
  w.place('t1');
  w.release('t1');
  assert.equal(w.rec('t1').leasedTo, 'node-a');
  assert.equal(w.claim('node-b'), null);
});

test('the manual lend refuses a held task before it takes a lease or calls the node', async () => {
  const w = world({ t1: { hold: hold('t1') } });
  let posts = 0;
  const out = await lendTask({ taskId: 't1', nodeId: 'node-a', pipelineDir: w.pipe, url: 'http://127.0.0.1:9/lend', tokenFile: '/nonexistent', env: w.env, post: async () => { posts += 1; return { status: 200 }; } });
  assert.equal(out.ok, false);
  assert.match(out.reason, /on hold/);
  assert.equal(posts, 0);
  assert.equal(w.lent().length, 0);
});
