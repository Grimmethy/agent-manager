'use strict';

// Block-count reset rule for claimNext() in src/node-claim.js (nodeBlockedCount): a node that blocked a task MAX_NODE_BLOCKS (2) times stops being offered it,
// unless a real fresh start (latestFreshStart in src/cloud-pass-cap.js) came after those blocks. Cases: two blocks and nothing after (not offered); two blocks then an answer
// (offered); two blocks then an amend (offered); amend then two more blocks (not offered); two blocks then a plain requeue (not offered); blocks by another node (not counted);
// an entry with no readable time (counted); an unreadable history (claim result unchanged).
// Uses node:test and node:assert with a temp dir per test. Fixed timestamps, injected now, env and readRemote. No timers, no network, no real queue directory.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimNext } = require('../src/node-claim.js');

const NOW = Date.parse('2026-12-25T08:00:00Z');
const T1 = '2026-12-25T06:00:00Z';
const T2 = '2026-12-25T06:10:00Z';
const T3 = '2026-12-25T06:20:00Z';
const T4 = '2026-12-25T06:30:00Z';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-block-count-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pipe = path.join(root, 'pipe');
  const pending = path.join(pipe, 'queue', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  fs.mkdirSync(path.join(pipe, 'queue', 'adhoc'), { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  return { pipe, pending, env: { AGENT_MANAGER_NODES_DIR: nodesDir } };
}

// A pending task with the given history. The file mtime is fixed so the claim order is deterministic.
function writeTask(pending, id, history) {
  const file = path.join(pending, `${id}.json`);
  const record = { id, title: id, source: 'manual', domain: 'adhoc', promptContext: { rawText: 'task text' } };
  if (history !== undefined) record.history = history;
  fs.writeFileSync(file, JSON.stringify(record));
  const secs = NOW / 1000 - 3600;
  fs.utimesSync(file, secs, secs);
}

// claimNext returns null when nothing is claimed; normalize that to { task: null }.
function claimAs(node, pipe, env) {
  const r = claimNext({ nodeId: node, claimant: node, pipelineDirs: [pipe], env, now: NOW, readRemote: () => '' });
  return { task: r && r.task ? r.task : null };
}

const blocks = (node, ...times) => times.map((at) => ({ stage: `node-blocked ${node}`, at }));

test('two blocks and nothing after: the task is not offered to the node', (t) => {
  const { pipe, pending, env } = setup(t);
  writeTask(pending, 'task-a', blocks('node-a', T1, T2));
  const r = claimAs('node-a', pipe, env);
  assert.equal(r.task, null);
});

test('two blocks, then an answer: the task is offered to the node', (t) => {
  const { pipe, pending, env } = setup(t);
  writeTask(pending, 'task-b', [...blocks('node-a', T1, T2), { stage: 'needs-clarification-resolved', at: T3 }]);
  const r = claimAs('node-a', pipe, env);
  assert.ok(r.task, 'task is offered after an answer');
  assert.equal(r.task.id, 'task-b');
});

test('two blocks, then an amend: the task is offered to the node', (t) => {
  const { pipe, pending, env } = setup(t);
  writeTask(pending, 'task-c', [...blocks('node-a', T1, T2), { stage: 'amended', at: T3, reason: 'fix facts', files: null }]);
  const r = claimAs('node-a', pipe, env);
  assert.ok(r.task, 'task is offered after an amend');
  assert.equal(r.task.id, 'task-c');
});

test('amend, then two more blocks: the task is not offered to the node', (t) => {
  const { pipe, pending, env } = setup(t);
  writeTask(pending, 'task-d', [{ stage: 'amended', at: T1, reason: 'fix facts', files: null }, ...blocks('node-a', T2, T3)]);
  const r = claimAs('node-a', pipe, env);
  assert.equal(r.task, null);
});

test('two blocks, then a plain requeue: the task is not offered to the node', (t) => {
  const { pipe, pending, env } = setup(t);
  writeTask(pending, 'task-e', [...blocks('node-a', T1, T2), { stage: 'requeued', at: T3, detail: 'requeued by operator' }]);
  const r = claimAs('node-a', pipe, env);
  assert.equal(r.task, null);
});

test('blocks by another node do not count against the claimant', (t) => {
  const { pipe, pending, env } = setup(t);
  writeTask(pending, 'task-f', blocks('node-b', T1, T2));
  const r = claimAs('node-a', pipe, env);
  assert.ok(r.task, 'node-a is offered a task that only node-b blocked');
  assert.equal(r.task.id, 'task-f');
});

test('an entry with no readable time still counts toward the block limit', (t) => {
  const { pipe, pending, env } = setup(t);
  writeTask(pending, 'task-g', [{ stage: 'node-blocked node-a', at: T1 }, { stage: 'node-blocked node-a' }]);
  const r = claimAs('node-a', pipe, env);
  assert.equal(r.task, null);
});

test('an unreadable history keeps the claim result unchanged', (t) => {
  const { pipe, pending, env } = setup(t);
  writeTask(pending, 'task-h', 'not-an-array');
  const r = claimAs('node-a', pipe, env);
  assert.ok(r.task, 'an unreadable history counts as no blocks, as before');
  assert.equal(r.task.id, 'task-h');
});
