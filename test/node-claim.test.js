'use strict';

// Cap tests for claimNext() in src/node-claim.js: the per-node cap on outstanding lent leases (src/node-cap.js).
// Cases: cap 3 with three lent rows gives no task and reason "at cap: 3 of 3 leases held"; cap 3 with two lent rows gives one task;
// expired and returned rows do not count; a cap registered in nodes.json is honoured; the env default applies when no cap is registered;
// and the no-nodeId path (the lend-task path) is unchanged by the cap.
// Uses node:test and node:assert with a temp dir per test. Injects now, env and readRemote. No timers, no network, no model calls.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimNext } = require('../src/node-claim.js');

const HOUR_MS = 60 * 60 * 1000;

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-cap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pipe = path.join(root, 'pipe');
  const pending = path.join(pipe, 'queue', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  fs.mkdirSync(path.join(pipe, 'queue', 'adhoc'), { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  return { pipe, pending, nodesDir, env: { AGENT_MANAGER_NODES_DIR: nodesDir } };
}

// A pending task record; secsAgo larger means older, so it is claimed earlier.
function writeTask(pending, id, secsAgo = 0) {
  const file = path.join(pending, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, title: id }));
  const t = Date.now() / 1000 - secsAgo;
  fs.utimesSync(file, t, t);
}

// nodes.json: a map of node id to record.
function writeNodes(nodesDir, nodes) {
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify(nodes));
}

// leases.json: a map of task id to lease row. rows is [{ taskId, nodeId, state, expiresAt }].
function writeLeases(nodesDir, rows) {
  const map = {};
  for (const r of rows) map[r.taskId] = { taskId: r.taskId, nodeId: r.nodeId, leasedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: r.expiresAt, state: r.state };
  fs.writeFileSync(path.join(nodesDir, 'leases.json'), JSON.stringify(map));
}

const future = (now) => new Date(now + HOUR_MS).toISOString();
const past = (now) => new Date(now - HOUR_MS).toISOString();

test('cap 3 with three lent rows gives no task and the reason "at cap: 3 of 3 leases held"', (t) => {
  const { pipe, pending, nodesDir, env } = setup(t);
  const now = Date.now();
  writeTask(pending, 'waiting-a', 10);
  writeLeases(nodesDir, [
    { taskId: 'held-1', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
    { taskId: 'held-2', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
    { taskId: 'held-3', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
  ]);
  writeNodes(nodesDir, { 'node-a': { id: 'node-a', concurrencyCap: 3 } });
  const r = claimNext({ nodeId: 'node-a', claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.equal(r.task, null);
  assert.equal(r.reason, 'at cap: 3 of 3 leases held');
});

test('cap 3 with two lent rows gives exactly one task', (t) => {
  const { pipe, pending, nodesDir, env } = setup(t);
  const now = Date.now();
  writeTask(pending, 'waiting-b', 10);
  writeLeases(nodesDir, [
    { taskId: 'held-1', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
    { taskId: 'held-2', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
  ]);
  writeNodes(nodesDir, { 'node-a': { id: 'node-a', concurrencyCap: 3 } });
  const r = claimNext({ nodeId: 'node-a', claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r.task, 'one task is lent below the cap');
  assert.equal(r.task.id, 'waiting-b');
  assert.equal(r.reason, undefined);
});

test('expired and returned rows do not count toward the cap', (t) => {
  const { pipe, pending, nodesDir, env } = setup(t);
  const now = Date.now();
  writeTask(pending, 'waiting-c', 10);
  writeLeases(nodesDir, [
    { taskId: 'held-1', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
    { taskId: 'held-2', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
    { taskId: 'old-expired', nodeId: 'node-a', state: 'lent', expiresAt: past(now) },
    { taskId: 'old-returned', nodeId: 'node-a', state: 'returned', expiresAt: future(now) },
  ]);
  writeNodes(nodesDir, { 'node-a': { id: 'node-a', concurrencyCap: 3 } });
  const r = claimNext({ nodeId: 'node-a', claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r.task, 'two live rows are under a cap of 3, so one task is lent');
  assert.equal(r.task.id, 'waiting-c');
});

test('a concurrencyCap registered in nodes.json is honoured over the env default', (t) => {
  const { pipe, pending, nodesDir, env } = setup(t);
  const now = Date.now();
  writeTask(pending, 'waiting-d', 10);
  writeLeases(nodesDir, [
    { taskId: 'held-1', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
  ]);
  // The registry says cap 1; the env default (3) would still allow a claim with one lent row.
  writeNodes(nodesDir, { 'node-a': { id: 'node-a', concurrencyCap: 1 } });
  const envWithDefault = { ...env, AGENT_MANAGER_NODE_MAX_OUTSTANDING: '3' };
  const r = claimNext({ nodeId: 'node-a', claimant: 'node-a', pipelineDirs: [pipe], env: envWithDefault, now, readRemote: () => '' });
  assert.equal(r.task, null);
  assert.equal(r.reason, 'at cap: 1 of 1 leases held');
});

test('the env default applies when no cap is registered for the node', (t) => {
  const { pipe, pending, nodesDir, env } = setup(t);
  const now = Date.now();
  writeTask(pending, 'waiting-e', 10);
  writeLeases(nodesDir, [
    { taskId: 'held-1', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
    { taskId: 'held-2', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
  ]);
  // No nodes.json entry for node-a: the env default AGENT_MANAGER_NODE_MAX_OUTSTANDING (2) is the cap.
  const envDefault = { ...env, AGENT_MANAGER_NODE_MAX_OUTSTANDING: '2' };
  const r = claimNext({ nodeId: 'node-a', claimant: 'node-a', pipelineDirs: [pipe], env: envDefault, now, readRemote: () => '' });
  assert.equal(r.task, null);
  assert.equal(r.reason, 'at cap: 2 of 2 leases held');
});

test('no nodeId (the lend-task path) is unchanged: the cap is not applied and a task is lent', (t) => {
  const { pipe, pending, nodesDir, env } = setup(t);
  const now = Date.now();
  writeTask(pending, 'waiting-f', 10);
  writeLeases(nodesDir, [
    { taskId: 'held-1', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
    { taskId: 'held-2', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
    { taskId: 'held-3', nodeId: 'node-a', state: 'lent', expiresAt: future(now) },
  ]);
  writeNodes(nodesDir, { 'node-a': { id: 'node-a', concurrencyCap: 1 } });
  // nodeId null: the cap check is skipped (it runs only when nodeId is set). dispatchQueue is off, so this is the lease path.
  const r = claimNext({ nodeId: null, claimant: 'wok', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r.task, 'the lend path still lends with no nodeId');
  assert.equal(r.task.id, 'waiting-f');
  assert.equal(r.reason, undefined);
});
