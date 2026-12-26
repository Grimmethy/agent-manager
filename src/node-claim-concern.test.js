'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A CEO concern (source 'ceo_concern') is script-handled on the primary and writes the primary queue, so a node is never
// offered one. Covers both claim paths: the dispatch-queue scan and the lease scan. Uses node:test; temp dirs only.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { writeQueue, readQueue } = require('./dispatch-queue-store.js');

const REMOTE = () => 'https://example.invalid/repo.git';

// A temp world: one pipeline dir with a pending queue, a node registry, and the env the claim reads.
function world(records, { dispatchEntries = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-concern-'));
  const pipe = path.join(root, 'pipe');
  for (const q of ['pending', 'adhoc']) fs.mkdirSync(path.join(pipe, 'queue', q), { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  const nowMs = Date.now();
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ 'node-a': { id: 'node-a', lastSeen: new Date(nowMs).toISOString() } }));
  for (const rec of records) {
    fs.writeFileSync(path.join(pipe, 'queue', 'pending', `${rec.id}.json`), JSON.stringify({ domain: 'adhoc', source: 'manual', ...rec }));
  }
  const env = { AGENT_MANAGER_NODES_DIR: nodesDir, AGENT_MANAGER_PIPELINE_DIR: pipe };
  const prev = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(root, 'dispatch-queue.json');
  if (dispatchEntries) {
    writeQueue(dispatchEntries.map((id) => ({ id: crypto.randomUUID(), taskId: id, project: pipe, laneTypes: ['node'], size: 'normal', reason: 'r' })));
  }
  const restore = () => { if (prev === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prev; };
  return { root, pipe, env, nowMs, restore };
}

const CONCERN = { id: 'concern-1', title: 'CEO concern', source: 'ceo_concern', domain: 'adhoc' };
const ORDINARY = { id: 'ordinary-1', title: 'Ordinary manual work', source: 'manual', domain: 'adhoc' };

test('the lease claim path never offers a ceo_concern and records it in skipped', () => {
  const w = world([CONCERN, ORDINARY]);
  try {
    const skipped = [];
    const got = require('./node-claim.js').claimNext({
      nodeId: 'node-a', claimant: 'node-a', pipelineDirs: [w.pipe], env: w.env, now: w.nowMs,
      readRemote: REMOTE, requireRemote: true, skipped,
    });
    assert.ok(got && got.task, 'the ordinary task is still claimable');
    assert.notEqual(got.task.id, 'concern-1', 'a ceo_concern is never lent');
    assert.ok(skipped.some((s) => s.taskId === 'concern-1' && s.reason === 'concern-stays-on-primary'), 'the concern is recorded in skipped');
  } finally { w.restore(); }
});

test('the dispatch-queue claim path never offers a ceo_concern and records it in skipped', () => {
  const w = world([CONCERN, ORDINARY], { dispatchEntries: ['concern-1', 'ordinary-1'] });
  try {
    const skipped = [];
    const got = require('./node-claim.js').claimNext({
      nodeId: 'node-a', claimant: 'node-a', dispatchQueue: true, pipelineDirs: [w.pipe], env: w.env, now: w.nowMs,
      readRemote: REMOTE, requireRemote: true, skipped,
    });
    assert.ok(got && got.task, 'the ordinary task is still claimable');
    assert.notEqual(got.task.id, 'concern-1', 'a ceo_concern is never lent');
    assert.ok(skipped.some((s) => s.taskId === 'concern-1' && s.reason === 'concern-stays-on-primary'), 'the concern is recorded in skipped');
    const concernEntry = readQueue().find((e) => e.taskId === 'concern-1');
    assert.equal(concernEntry.claimedBy, undefined, 'the concern entry is not claimed by the node');
  } finally { w.restore(); }
});
