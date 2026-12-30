'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the lent copy claimNext() hands to a node: dependsOn is removed from the COPY (a node's pipeline cannot see
// the predecessor pieces, so it would skip the task for ever), dependsOnResolved carries the ids wok verified plus the
// checkedAt time claimNext was given, and the wok file keeps dependsOn. A dependency that is not done on wok is never lent.
// node:test / node:assert, a temp dir per test, injected now and readRemote; no child processes, no timers. The POST /claim cases below use one loopback server on an
// ephemeral port (src/node-registry-server.js): a task already leasedTo the claiming node is held, not lent again. Then promoteAdhoc (src/node-promote-adhoc.js) cases.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimNext } = require('./node-claim.js');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-dep-'));
  const pipe = path.join(root, 'pipe');
  for (const d of ['pending', 'adhoc', 'done']) fs.mkdirSync(path.join(pipe, 'queue', d), { recursive: true });
  const nodesDir = path.join(root, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  return { pipe, env: { AGENT_MANAGER_NODES_DIR: nodesDir } };
}

// A predecessor counts as done on wok when its done record carries mergedAt (the release signal task-sources.js reads).
const DONE = { mergedAt: '2026-11-16T00:00:00.000Z', terminalDisposition: 'merged' };

function write(pipe, dir, id, fields = {}) {
  const file = path.join(pipe, 'queue', dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, title: id, ...fields }));
  return file;
}

test('a task whose dependencies are done on wok is lent without dependsOn and with dependsOnResolved ids and checkedAt', () => {
  const { pipe, env } = setup();
  write(pipe, 'done', 'dep-a', DONE);
  write(pipe, 'done', 'dep-b', DONE);
  write(pipe, 'pending', 'task-x', { dependsOn: ['dep-a', 'dep-b'] });
  const now = Date.parse('2026-11-17T05:30:00Z');
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r, 'the task must be lent');
  assert.strictEqual(r.task.id, 'task-x');
  assert.ok(!('dependsOn' in r.task), 'the lent copy must not carry dependsOn');
  assert.deepStrictEqual(r.task.dependsOnResolved.ids, ['dep-a', 'dep-b']);
  assert.strictEqual(r.task.dependsOnResolved.checkedAt, now);
  assert.strictEqual(r.task.leasedTo, 'node-a');
});

test('the record kept on wok still has its dependsOn', () => {
  const { pipe, env } = setup();
  write(pipe, 'done', 'dep-a', DONE);
  const file = write(pipe, 'pending', 'task-x', { dependsOn: ['dep-a'] });
  claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '' });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).dependsOn, ['dep-a']);
});

test('a task with no dependsOn gets an empty ids list', () => {
  const { pipe, env } = setup();
  write(pipe, 'pending', 'task-y');
  const now = Date.parse('2026-11-17T05:31:00Z');
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now, readRemote: () => '' });
  assert.ok(r);
  assert.deepStrictEqual(r.task.dependsOnResolved, { ids: [], checkedAt: now });
});

test('a dependency that is not done on wok means the task is not lent', () => {
  const { pipe, env } = setup();
  write(pipe, 'pending', 'task-z', { dependsOn: ['not-done-yet'] });
  const r = claimNext({ claimant: 'node-a', pipelineDirs: [pipe], env, now: Date.now(), readRemote: () => '' });
  assert.strictEqual(r, null);
});

// POST /claim through createServer with the real claimNext (readRemote stubbed): node-a is registered, the settle pass is a no-op, and spy collects the held list claimNext got.
const http = require('http');
const { createServer } = require('./node-registry-server.js');
const { registerNode } = require('./node-registry.js');
const { lendLease } = require('./lease-ledger.js');
const { promoteAdhoc } = require('./node-promote-adhoc.js');
const { disarmSettle } = require('./lease-settle-timer.js');
const serverEnv = (env) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AGENT_MANAGER_'))), HOME: '/nonexistent-home', AGENT_MANAGER_STATE_DIR: env.AGENT_MANAGER_NODES_DIR, AGENT_MANAGER_PIPELINE_DIR: env.AGENT_MANAGER_NODES_DIR, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(env.AGENT_MANAGER_NODES_DIR, 'switch'), ...env });
const readRemote = () => 'git@example:r.git';
async function claimVia(pipe, env, spy = []) {
  const { token } = registerNode({ id: 'node-a', address: '127.0.0.1', cores: 4 }, env);
  const server = createServer({ env, now: () => NOW, sweep: async () => {}, notify: async () => {}, pipelineDirs: [pipe], settleExpired: async () => ({ merged: [], renewed: [], released: [], blocked: [], failed: [] }), claimNext: (o) => { spy.push(o.held.slice()); return claimNext({ ...o, readRemote }); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/claim', method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve(JSON.parse(t))); });
      req.on('error', reject);
      req.end(JSON.stringify({ id: 'node-a', held: [] }));
    }).then((reply) => { if (reply.lease) disarmSettle(reply.lease.taskId); return reply; });   // the lent lease arms a 1 h settle timer
  } finally { await new Promise((r) => server.close(r)); }
}
const NOW = Date.now();
const idOf = (task) => (task ? task.id : null);

test('POST /claim holds a task already leasedTo the claimant (by task id) and leaves its record byte-for-byte unchanged', async () => {
  const { pipe, env: base } = setup();
  const env = serverEnv(base);
  const file = write(pipe, 'pending', 'task-a', { leasedTo: 'node-a' });
  lendLease('task-a', 'node-a', { now: NOW, env });   // a live lease row, so the settle pass keeps the stamp
  write(pipe, 'pending', 'task-b');
  const before = fs.readFileSync(file);
  const spy = [];
  const reply = await claimVia(pipe, env, spy);
  assert.deepStrictEqual(spy, [['task-a']]);
  assert.strictEqual(idOf(reply.task), 'task-b');
  assert.ok(fs.readFileSync(file).equals(before));
});

test('POST /claim still lends a task whose leasedTo is null', async () => {
  const { pipe, env: base } = setup();
  write(pipe, 'pending', 'task-b', { leasedTo: null });
  const reply = await claimVia(pipe, serverEnv(base));
  assert.strictEqual(idOf(reply.task), 'task-b');
});

test('POST /claim answers a task leased to another node the same as claimNext without the filter', async () => {
  const fresh = () => {
    const s = setup();
    const env = serverEnv(s.env);
    write(s.pipe, 'pending', 'task-c', { leasedTo: 'node-b' });
    lendLease('task-c', 'node-b', { now: NOW, env });
    return { pipe: s.pipe, env };
  };
  const a = fresh();
  const reply = await claimVia(a.pipe, a.env);
  const b = fresh();
  const direct = claimNext({ claimant: 'node-a', held: [], pipelineDirs: [b.pipe], env: b.env, now: NOW, readRemote, requireRemote: true });
  assert.strictEqual(idOf(reply.task), idOf(direct && direct.task));
});

// promoteAdhoc moves a record only when leasedTo is the node, it is resolved and has no dependsOn; state.blocked is passed through unchanged (its header).
const rec = (id, fields = {}) => ({ id, leasedTo: 'node-a', dependsOnResolved: { ids: [], checkedAt: NOW }, ...fields });

test('promoteAdhoc: leased and resolved is promoted, unresolved stays in adhoc', () => {
  const s = promoteAdhoc('node-a', { adhoc: [rec('t1'), rec('t2', { dependsOn: ['d1'], dependsOnResolved: null })], pending: [], blocked: [] });
  assert.deepStrictEqual(s.pending.map((r) => r.id), ['t1']);
  assert.deepStrictEqual(s.adhoc.map((r) => r.id), ['t2']);
});

test('promoteAdhoc: a blocked record is passed through and not promoted; an id already in pending is not duplicated', () => {
  const blocked = [rec('t3')];
  const kept = { id: 't1', title: 'already here' };
  const s = promoteAdhoc('node-a', { adhoc: [rec('t1')], pending: [kept], blocked });
  assert.strictEqual(s.blocked, blocked);
  assert.deepStrictEqual(s.pending, [kept]);
});
