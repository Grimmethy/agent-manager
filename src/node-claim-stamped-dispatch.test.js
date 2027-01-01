'use strict';
require('./test-tmp-cleanup');

// Dispatch mode: a task stamped for the node is offered although the node holds an old copy, and never while the node works on it.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeQueue } = require('./dispatch-queue-store.js');
const { listLeases } = require('./lease-ledger.js');
const { claimNext } = require('./node-claim.js');

function world(records, entries = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-stamped-'));
  const pipe = path.join(root, 'pipe');
  for (const q of ['pending', 'adhoc']) fs.mkdirSync(path.join(pipe, 'queue', q), { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ 'node-a': { id: 'node-a', lastSeen: new Date(now).toISOString() } }));
  const env = { AGENT_MANAGER_NODES_DIR: nodesDir, AGENT_MANAGER_PIPELINE_DIR: pipe };
  for (const [id, fields] of Object.entries(records)) fs.writeFileSync(path.join(pipe, 'queue', 'pending', `${id}.json`), JSON.stringify({ id, title: id, ...fields }));
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(root, 'dispatch-queue.json');
  writeQueue(entries);
  const claim = (extra = {}) => claimNext({ nodeId: 'node-a', claimant: 'node-a', dispatchQueue: true, offerStamped: true, pipelineDirs: [pipe], env, now, readRemote: () => 'https://example.invalid/r.git', requireRemote: true, held: Object.keys(records), ...extra });
  const rec = (id) => JSON.parse(fs.readFileSync(path.join(pipe, 'queue', 'pending', `${id}.json`), 'utf8'));
  return { env, claim, rec, now };
}
const STAMP = { pinnedWorker: 'node-a', carryModel: 'claude-sonnet-x' };

test('a stamped task the node holds an old copy of is lent with its model, a lease and the stamp kept, once', () => {
  const w = world({ t1: STAMP });
  const got = w.claim();
  assert.equal(got.task.id, 't1');
  assert.equal(got.task.carryModel, 'claude-sonnet-x');
  assert.equal(w.rec('t1').pinnedWorker, 'node-a');
  assert.equal(listLeases(w.env).filter((l) => l.taskId === 't1' && l.state === 'lent').length, 1);
  assert.equal(w.claim(), null);
});

test('not offered while the node has it in flight, even after its lease ran out', () => {
  const w = world({ t1: STAMP });
  assert.equal(w.claim({ inflight: ['t1'] }), null);
  w.claim();
  assert.equal(w.claim({ inflight: ['t1'], now: w.now + 7200000 }), null);
});

test('not offered without a list of what is in flight, to another node, unstamped, or blocked twice', () => {
  const blocks = [1, 2].map(() => ({ stage: 'node-blocked node-a', at: new Date().toISOString() }));
  assert.equal(world({ t1: STAMP }).claim({ offerStamped: false }), null);
  assert.equal(world({ t1: { ...STAMP, leasedTo: 'node-a' } }).claim(), null);
  assert.equal(world({ t1: { pinnedWorker: 'node-b' }, t2: {}, t3: { ...STAMP, history: blocks } }).claim(), null);
});

test('a claimed queue entry keeps the task out of the stamped offer', () => {
  const w = world({ t1: STAMP }, [{ id: require('crypto').randomUUID(), project: '/p', reason: 'r', size: 'normal', taskId: 't1', laneTypes: ['node'], claimedBy: 'node-a', claimedAt: new Date().toISOString() }]);
  assert.equal(w.claim(), null);
});

test('the registry asks for the stamped offer only from a dispatch node that listed what it has in flight', async () => {
  const http = require('node:http');
  const { createServer } = require('./node-registry-server.js');
  const { registerNode } = require('./node-registry.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-stamped-srv-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'switch'), AGENT_MANAGER_NODE_DISPATCH: 'node-a' };
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(dir, 'dispatch-queue.json');
  const { token } = registerNode({ id: 'node-a', address: '127.0.0.1', cores: 4 }, env);
  const seen = [];
  const server = createServer({ env, sweep: async () => {}, notify: async () => {}, claimNext: (o) => { seen.push(o.offerStamped); return null; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = (body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/claim', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  try {
    await post({ id: 'node-a', inflight: [] });
    await post({ id: 'node-a' });
    assert.deepEqual(seen, [true, false]);
  } finally { await new Promise((r) => server.close(r)); }
});

test('a task just lent as stamped is not lent again through an unclaimed queue entry', () => {
  const entry = { id: require('crypto').randomUUID(), project: '/p', reason: 'r', size: 'normal', taskId: 't1', laneTypes: ['node'] };
  const w = world({ t1: STAMP }, [entry]);
  assert.equal(w.claim({ held: [] }).task.id, 't1');
  assert.equal(w.claim({ held: [] }), null);
});

test('a lease that ran out while the node still works on the task does not let the queue walk lend it', () => {
  const entry = { id: require('crypto').randomUUID(), project: '/p', reason: 'r', size: 'normal', taskId: 't1', laneTypes: ['node'] };
  const w = world({ t1: {} }, [entry]);
  assert.equal(w.claim({ held: [], inflight: ['t1'] }), null);
});

test('a stamp written after an earlier claim looked at the record is seen on the next claim', () => {
  const w = world({ t1: {} });
  assert.equal(w.claim(), null);
  const file = path.join(process.env.AGENT_MANAGER_DISPATCH_QUEUE, '..', 'pipe', 'queue', 'pending', 't1.json');
  fs.writeFileSync(file, JSON.stringify({ id: 't1', title: 't1', ...STAMP }));
  assert.equal(w.claim().task.id, 't1');
});

test('a heartbeat that still lists the old copy does not take a fresh lease back, and a block with new detail does', async () => {
  const http = require('node:http');
  const { createServer } = require('./node-registry-server.js');
  const { registerNode } = require('./node-registry.js');
  const w = world({ t1: { ...STAMP, history: [{ stage: 'node-blocked node-a', at: new Date().toISOString() }] } });
  const env = { ...w.env, HOME: '/nonexistent-home', AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(w.env.AGENT_MANAGER_NODES_DIR, 'switch'), AGENT_MANAGER_NODE_DISPATCH: 'node-a' };
  const { token } = registerNode({ id: 'node-a', address: '127.0.0.1', cores: 4 }, env);
  assert.equal(w.claim().task.id, 't1');
  const server = createServer({ env, pipelineDirs: [env.AGENT_MANAGER_PIPELINE_DIR], sweep: async () => {}, notify: async () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const beat = (extra) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/heartbeat', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', reject);
    req.end(JSON.stringify({ id: 'node-a', inFlight: [], blocked: ['t1'], ...extra }));
  });
  try {
    await beat({});
    assert.equal(w.rec('t1').leasedTo, 'node-a');
    assert.equal(w.rec('t1').history.length, 1);
    await beat({ blockedDetails: [{ id: 't1', blockedReason: 'blocked again' }] });
    assert.equal(w.rec('t1').leasedTo, undefined);
    assert.equal(w.rec('t1').history.length, 2);
  } finally { server.close(); }
});
