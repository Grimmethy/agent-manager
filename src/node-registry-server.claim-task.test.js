'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// POST /claim with payload.task: a named pull goes to claimNamed only, never to the unnamed claimNext.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createServer } = require('./node-registry-server.js');
const { registerNode } = require('./node-registry.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);

async function start({ claimNamed, hasNamed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-task-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'switch') };
  const { token } = registerNode({ id: 'grimm', address: '127.0.0.1', cores: 4 }, env);
  const calls = { next: 0, named: [] };
  const opts = {
    env,
    now: () => T0,
    sweep: async () => {},
    notify: async () => {},
    claimNext: () => { calls.next += 1; return { task: { id: 'OTHER' }, lease: null, repo: 'r' }; },
  };
  if (hasNamed) opts.claimNamed = (o) => { calls.named.push(o); return claimNamed(o); };
  else opts.claimNamed = null;
  const server = createServer(opts);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const post = (body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/claim', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
  return { calls, post, port, token, close: () => new Promise((r) => server.close(r)) };
}

for (const [label, task] of [['a number', 5], ['an empty string', ''], ['a string over 300 chars', 'x'.repeat(301)], ['an object', {}]]) {
  test(`task is ${label}: 400 and no claim function is called`, async () => {
    const s = await start({ claimNamed: () => ({ task: { id: 'N' } }) });
    try {
      const r = await s.post({ id: 'grimm', task });
      assert.equal(r.status, 400);
      assert.equal(r.body.ok, false);
      assert.equal(s.calls.next, 0);
      assert.equal(s.calls.named.length, 0);
    } finally { await s.close(); }
  });
}

test('a valid task that claimNamed lends: the success reply, claimNext untouched', async () => {
  const s = await start({ claimNamed: () => ({ task: { id: 'T9' }, lease: null, repo: 'r' }) });
  try {
    const r = await s.post({ id: 'grimm', task: 'T9' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.task.id, 'T9');
    assert.equal(r.body.repo, 'r');
    assert.equal(s.calls.named.length, 1);
    assert.equal(s.calls.named[0].taskId, 'T9');
    assert.equal(s.calls.next, 0);
  } finally { await s.close(); }
});

test('claimNamed returns null: task null with reason named-task-not-lendable, claimNext untouched', async () => {
  const s = await start({ claimNamed: () => ({ task: null, reason: 'pinned-to-another-worker' }) });
  try {
    const r = await s.post({ id: 'grimm', task: 'T9' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task, null);
    assert.equal(r.body.reason, 'pinned-to-another-worker');
    assert.equal(s.calls.next, 0);
  } finally { await s.close(); }
});

test('claimNamed unavailable: the not-lendable reply, never a different task', async () => {
  const s = await start({ hasNamed: false });
  const orig = console.error;
  console.error = () => {};
  try {
    const r = await s.post({ id: 'grimm', task: 'T9' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task, null);
    assert.equal(r.body.reason, 'named-claim-unavailable');
    assert.equal(s.calls.next, 0);
  } finally { console.error = orig; await s.close(); }
});

test('a task string of exactly 300 characters is accepted and handed to claimNamed', async () => {
  const name = 'x'.repeat(300);
  const s = await start({ claimNamed: () => ({ task: { id: name }, lease: null, repo: 'r' }) });
  try {
    const r = await s.post({ id: 'grimm', task: name });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(s.calls.named.length, 1);
    assert.equal(s.calls.named[0].taskId, name);
    assert.equal(s.calls.next, 0);
  } finally { await s.close(); }
});

test('task true: 400 and no claim function is called', async () => {
  const s = await start({ claimNamed: () => ({ task: { id: 'N' } }) });
  try {
    const r = await s.post({ id: 'grimm', task: true });
    assert.equal(r.status, 400);
    assert.equal(r.body.ok, false);
    assert.equal(s.calls.next, 0);
    assert.equal(s.calls.named.length, 0);
  } finally { await s.close(); }
});

test('the named reply carries the lease claimNamed returned', async () => {
  const lease = { id: 'L-T9' };
  const s = await start({ claimNamed: () => ({ task: { id: 'T9' }, lease, repo: 'r' }) });
  try {
    const r = await s.post({ id: 'grimm', task: 'T9' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.lease, lease);
  } finally { await s.close(); }
});

async function rawClaim(s, body, authorization) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (authorization !== undefined) headers.Authorization = authorization;
    const req = http.request({ host: '127.0.0.1', port: s.port, path: '/claim', method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('a named claim with no bearer token: 401 and no claim function is called', async () => {
  const s = await start({ claimNamed: () => ({ task: { id: 'T9' }, lease: null, repo: 'r' }) });
  try {
    const r = await rawClaim(s, { id: 'grimm', task: 'T9' }, undefined);
    assert.equal(r.status, 401);
    assert.equal(s.calls.next, 0);
    assert.equal(s.calls.named.length, 0);
  } finally { await s.close(); }
});

test('a named claim with a wrong bearer token: 401 and no claim function is called', async () => {
  const s = await start({ claimNamed: () => ({ task: { id: 'T9' }, lease: null, repo: 'r' }) });
  try {
    const r = await rawClaim(s, { id: 'grimm', task: 'T9' }, 'Bearer not-the-token');
    assert.equal(r.status, 401);
    assert.equal(s.calls.next, 0);
    assert.equal(s.calls.named.length, 0);
  } finally { await s.close(); }
});

test('claimNamed returns null with no reason: reason is named-claim-unavailable', async () => {
  const s = await start({ claimNamed: () => null });
  try {
    const r = await s.post({ id: 'grimm', task: 'T9' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task, null);
    assert.equal(r.body.reason, 'named-claim-unavailable');
  } finally { await s.close(); }
});

test('claimNamed returns a reason: the reply carries that reason', async () => {
  const s = await start({ claimNamed: () => ({ task: null, reason: 'lease-held' }) });
  try {
    const r = await s.post({ id: 'grimm', task: 'T9' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task, null);
    assert.equal(r.body.reason, 'lease-held');
  } finally { await s.close(); }
});

test('no task: the unnamed claimNext path is unchanged', async () => {
  const s = await start({ claimNamed: () => null });
  try {
    const r = await s.post({ id: 'grimm' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task.id, 'OTHER');
    assert.equal(s.calls.next, 1);
    assert.equal(s.calls.named.length, 0);
  } finally { await s.close(); }
});
