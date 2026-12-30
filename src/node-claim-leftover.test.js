'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A queue/adhoc/ record whose id is also finished or live elsewhere is a leftover copy: no node claim path may lend it (lane seeding already skips it).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { writeQueue, readQueue } = require('./dispatch-queue-store.js');
const { claimNext, claimNamed } = require('./node-claim.js');

const REMOTE = () => 'https://example.invalid/repo.git';
const LEFTOVERS = {
  'was-done': ['done'],
  'was-retired': ['done', '_archived_no_action'],
  'was-archived': ['done', '_archived', '2026-11'],
  'is-held': ['needs-clarification'],
};

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-leftover-'));
  const pipe = path.join(root, 'pipe');
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  const nowMs = Date.now();
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ 'node-a': { id: 'node-a', lastSeen: new Date(nowMs).toISOString() } }));
  const put = (parts, id) => {
    const dir = path.join(pipe, 'queue', ...parts);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, title: id, domain: 'adhoc', source: 'manual' }));
  };
  for (const [id, parts] of Object.entries(LEFTOVERS)) { put(['adhoc'], id); put(parts, id); }
  put(['adhoc'], 'fresh');
  const env = { AGENT_MANAGER_NODES_DIR: nodesDir, AGENT_MANAGER_PIPELINE_DIR: pipe };
  const prev = process.env.AGENT_MANAGER_DISPATCH_QUEUE;
  process.env.AGENT_MANAGER_DISPATCH_QUEUE = path.join(root, 'dispatch-queue.json');
  writeQueue([...Object.keys(LEFTOVERS), 'fresh'].map((id) => ({ id: crypto.randomUUID(), taskId: id, project: pipe, laneTypes: ['node'], size: 'normal', reason: 'r' })));
  const restore = () => { if (prev === undefined) delete process.env.AGENT_MANAGER_DISPATCH_QUEUE; else process.env.AGENT_MANAGER_DISPATCH_QUEUE = prev; };
  const skipped = [];
  const opts = { nodeId: 'node-a', claimant: 'node-a', pipelineDirs: [pipe], env, now: nowMs, readRemote: REMOTE, requireRemote: true, skipped };
  return { pipe, opts, skipped, restore };
}

const refusedIds = (skipped) => skipped.filter((s) => s.reason === 'copy-elsewhere').map((s) => s.taskId).sort();

for (const [label, extra] of [['lease', {}], ['dispatch-queue', { dispatchQueue: true }]]) {
  test(`the ${label} claim path lends the fresh task and none of the leftover copies`, () => {
    const w = world();
    try {
      const got = claimNext({ ...w.opts, ...extra });
      assert.strictEqual(got && got.task && got.task.id, 'fresh');
      assert.ok(refusedIds(w.skipped).length > 0 || extra.dispatchQueue !== true, 'the dispatch walk records what it passed over');
      const again = claimNext({ ...w.opts, ...extra });
      assert.ok(!(again && again.task), `nothing else may be lent, got ${again && again.task && again.task.id}`);
      assert.deepStrictEqual([...new Set(refusedIds(w.skipped))], Object.keys(LEFTOVERS).sort());
      for (const id of Object.keys(LEFTOVERS)) {
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.pipe, 'queue', 'adhoc', `${id}.json`), 'utf8')).leasedTo, undefined, 'the record is not stamped');
        const entry = readQueue().find((e) => e.taskId === id);
        assert.strictEqual(entry.claimedBy, undefined, 'the entry is not claimed');
      }
    } finally { w.restore(); }
  });
}

test('the named claim refuses a leftover copy and still lends a fresh task', () => {
  const w = world();
  try {
    for (const id of Object.keys(LEFTOVERS)) assert.strictEqual(claimNamed(id, w.opts).reason, 'copy-elsewhere', id);
    assert.strictEqual(claimNamed('fresh', w.opts).task.id, 'fresh');
  } finally { w.restore(); }
});
