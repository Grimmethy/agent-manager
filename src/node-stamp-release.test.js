'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { releaseEndedStamps } = require('./node-stamp-release');

const NOW = Date.parse('2026-12-30T22:00:00Z');
const stamp = (at) => ({ stage: 'operator-assigned', at, detail: "stamped for node grimm; only that node's pull claims it" });
const OLD = '2026-12-30T20:00:00Z';

function setup(records) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-release-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  for (const [id, fields] of Object.entries(records)) {
    fs.writeFileSync(path.join(pipe, 'queue', 'pending', `${id}.json`), JSON.stringify({ id, pinnedWorker: 'grimm', history: [stamp(OLD)], ...fields }));
  }
  const offered = [];
  const run = (held, inflight = [], now = NOW) => releaseEndedStamps({ nodeId: 'grimm', held, inflight, pipelineDirs: [pipe], env: { HOME: pipe }, now, enqueue: (id) => offered.push(id), log: () => {} });
  const pinned = (id) => JSON.parse(fs.readFileSync(path.join(pipe, 'queue', 'pending', `${id}.json`), 'utf8')).pinnedWorker;
  return { run, pinned, offered, pipe };
}

test('a stamped task the node has ended loses its stamp and gets a dispatch entry', () => {
  const t = setup({ ended: {} });
  assert.deepEqual(t.run(['ended']), ['ended']);
  assert.equal(t.pinned('ended'), undefined);
  assert.deepEqual(t.offered, ['ended']);
});

test('the folders are looked at again only after five minutes', () => {
  const t = setup({ first: {}, later: {} });
  assert.deepEqual(t.run(['first']), ['first']);
  assert.deepEqual(t.run(['later'], [], NOW + 60 * 1000), []);
  assert.deepEqual(t.run(['later'], [], NOW + 6 * 60 * 1000), ['later']);
});

test('the stamp stays on work in flight, a fresh stamp, a task the node never had, a leased task and another node', () => {
  const t = setup({ flying: {}, fresh: { history: [stamp('2026-12-30T21:45:00Z')] }, unknown: {}, leased: { leasedTo: 'grimm' }, other: { pinnedWorker: 'worker-cloud2' } });
  assert.deepEqual(t.run(['flying', 'fresh', 'leased', 'other'], ['flying']), []);
  for (const id of ['flying', 'fresh', 'unknown', 'leased']) assert.equal(t.pinned(id), 'grimm', id);
  assert.equal(t.pinned('other'), 'worker-cloud2');
  assert.deepEqual(t.offered, []);
});

test('a claim request from a dispatch node takes back the stamp on a task it holds, before the claim', async () => {
  const { createServer } = require('./node-registry-server.js');
  const { registerNode } = require('./node-registry.js');
  const t = setup({ ended: {} });
  const nodes = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-release-nodes-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: nodes, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(nodes, 'switch'), AGENT_MANAGER_NODE_DISPATCH: 'grimm' };
  const { token } = registerNode({ id: 'grimm', address: '127.0.0.1', cores: 4 }, env);
  let atClaim;
  const server = createServer({
    env, now: () => NOW, sweep: async () => {}, notify: async () => {}, settleExpired: async () => {}, releaseUnheldNodeClaims: () => [], pipelineDirs: [t.pipe],
    claimNext: () => { atClaim = t.pinned('ended'); return { task: null, skipped: [] }; },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ id: 'grimm', held: ['ended'], inflight: [] }) });
    assert.equal(res.status, 200);
    assert.equal(atClaim, undefined);
    assert.equal(t.pinned('ended'), undefined);
  } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
});
