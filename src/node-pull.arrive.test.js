'use strict';

// arrive() step of pullOnce: a pinned task's old copies are archived before the new copy is written, and a refused write is reported as "already queued".

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pullOnce, makeState } = require('./node-pull.js');

function setup(task, { writeOk = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arrive-test-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'tok\n');
  const env = {
    AGENT_MANAGER_CLAIM_URL: 'http://claim.invalid/claim',
    AGENT_MANAGER_PIPELINE_DIR: path.join(dir, 'pipeline'),
    AGENT_MANAGER_NODE_ID: 'node-a',
    AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile,
  };
  const calls = [];
  const body = { ok: true, task, lease: { id: 'L1' }, repo: { remoteUrl: 'https://example.invalid/acme/repo.git' } };
  const deps = {
    fetch: async () => ({ ok: true, status: 200, json: async () => body }),
    ensureRepo: async () => ({ path: '/tmp/unused-checkout' }),
    archiveOldCopies: (pipelineDir, taskId) => calls.push(['archive', taskId]),
    writeAdhoc: (pipelineDir, record) => { calls.push(['write', record.id]); return writeOk; },
    log: () => {},
    heldIds: () => [],
  };
  return { env, deps, calls, state: makeState() };
}

test('a pinned task archives its old copies before the new copy is written to adhoc', async () => {
  const { env, deps, calls, state } = setup({ id: 'T1', pinnedWorker: 'node-a' });
  const res = await pullOnce({ env, deps, state });
  assert.equal(res.task.id, 'T1');
  assert.deepEqual(calls, [['archive', 'T1'], ['write', 'T1']]);
});

test('when writeAdhoc refuses, pullOnce fails with "task T2 is already queued" and records it on state', async () => {
  const { env, deps, calls, state } = setup({ id: 'T2' }, { writeOk: false });
  const res = await pullOnce({ env, deps, state });
  assert.match(JSON.stringify(res), /task T2 is already queued/);
  assert.equal(state.lastFailureReason, 'task T2 is already queued');
  assert.deepEqual(calls, [['archive', 'T2'], ['write', 'T2']]);
});

test('a lent task without pinnedWorker archives old copies before the new copy is written', async () => {
  const { env, deps, calls, state } = setup({ id: 'T3' });
  const res = await pullOnce({ env, deps, state });
  assert.equal(res.task.id, 'T3');
  assert.deepEqual(calls, [['archive', 'T3'], ['write', 'T3']]);
});

test('a lent task with no older copy on this node moves nothing and is written as before', async () => {
  const { env, deps, calls, state } = setup({ id: 'T4' });
  const res = await pullOnce({ env, deps, state });
  assert.equal(res.task.id, 'T4');
  assert.deepEqual(calls, [['archive', 'T4'], ['write', 'T4']]);
});

test('when the archive throws, it is logged with the existing message and the record is still written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arrive-test-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'tok\n');
  const env = {
    AGENT_MANAGER_CLAIM_URL: 'http://claim.invalid/claim',
    AGENT_MANAGER_PIPELINE_DIR: path.join(dir, 'pipeline'),
    AGENT_MANAGER_NODE_ID: 'node-a',
    AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile,
  };
  const logs = [];
  const archiveError = new Error('disk full');
  const body = { ok: true, task: { id: 'T5' }, lease: { id: 'L5' }, repo: { remoteUrl: 'https://example.invalid/acme/repo.git' } };
  const deps = {
    fetch: async () => ({ ok: true, status: 200, json: async () => body }),
    ensureRepo: async () => ({ path: '/tmp/unused-checkout' }),
    archiveOldCopies: () => { throw archiveError; },
    writeAdhoc: (pipelineDir, record) => true,
    log: (msg) => logs.push(msg),
    heldIds: () => [],
  };
  const state = makeState();
  const res = await pullOnce({ env, deps, state });
  assert.equal(res.task.id, 'T5');
  assert.equal(logs.length, 2);
  assert.match(logs[0], /node-pull: could not archive old copies of T5: disk full/);
  assert.match(logs[1], /node-pull: took task T5/);
});
