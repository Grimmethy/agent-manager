'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// POST /claim with payload.task: a named claim hands out that task or task:null, never a different task.
// Characterizes current behavior with injected fakes; no live queue, no model.
// The doc test (e) reads docs/agents/nodes.md and checks one sentence about named claims. It cannot check the prose
// beyond that sentence, and the mutation check does not reach Markdown; the server code is what the other tests pin.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createServer } = require('./node-registry-server.js');
const { registerNode } = require('./node-registry.js');
const { leaseFor } = require('./lease-ledger.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);

// Copy the process environment with every AGENT_MANAGER_* key removed, then point state at a temp dir.
function cleanEnv(dir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('AGENT_MANAGER_')) env[k] = v;
  }
  env.HOME = '/nonexistent-home';
  env.AGENT_MANAGER_NODES_DIR = dir;
  env.AGENT_MANAGER_STATE_DIR = dir;
  env.AGENT_MANAGER_PIPELINE_DIR = dir;
  env.AGENT_MANAGER_DISABLED_WORKERS_DIR = path.join(dir, 'switch');
  return env;
}

async function start({ claimNamed, hasNamed = true, claimNextTask = { id: 'A' } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-named-'));
  const env = cleanEnv(dir);
  const { token } = registerNode({ id: 'grimm', address: '127.0.0.1', cores: 4 }, env);
  const calls = { next: 0, named: [] };
  const opts = {
    env,
    now: () => T0,
    sweep: async () => {},
    notify: async () => {},
    claimNext: () => { calls.next += 1; return { task: claimNextTask, lease: null, repo: 'r' }; },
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
  return { env, calls, post, close: () => new Promise((r) => server.close(r)) };
}

// (a) a claim naming B returns B with its lease; the unnamed claimNext (which would offer A) is never used, and A is not leased.
test('(a) claim naming B returns B with its lease and leaves A unleased', async () => {
  const lease = { taskId: 'B', nodeId: 'grimm', expiresAt: new Date(T0 + 3600000).toISOString() };
  const s = await start({ claimNamed: () => ({ task: { id: 'B' }, lease, repo: 'r' }) });
  try {
    const r = await s.post({ id: 'grimm', task: 'B' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.task.id, 'B');
    assert.deepEqual(r.body.lease, lease, 'the response carries the lease claimNamed returned');
    assert.equal(s.calls.named.length, 1);
    assert.equal(s.calls.named[0].taskId, 'B');
    assert.equal(s.calls.next, 0);
    assert.ok(!leaseFor('A', s.env), 'task A must not be leased');
  } finally { await s.close(); }
});

// (b) a claim naming an unlendable task returns task:null with the reason and adds no ledger entry.
test('(b) claim naming an unlendable task returns task:null with reason and no ledger entry', async () => {
  const s = await start({ claimNamed: () => ({ task: null, reason: 'pinned-to-another-worker' }) });
  try {
    const r = await s.post({ id: 'grimm', task: 'T9' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task, null);
    assert.equal(r.body.reason, 'pinned-to-another-worker');
    assert.equal(s.calls.next, 0);
    assert.ok(!leaseFor('T9', s.env), 'no ledger entry for the unlendable task');
  } finally { await s.close(); }
});

// (c) a malformed task value is rejected with 400 before any claim function runs.
test('(c) malformed task returns 400', async () => {
  const s = await start({ claimNamed: () => ({ task: { id: 'N' } }) });
  try {
    const r = await s.post({ id: 'grimm', task: 5 });
    assert.equal(r.status, 400);
    assert.equal(r.body.ok, false);
    assert.equal(s.calls.next, 0);
    assert.equal(s.calls.named.length, 0);
  } finally { await s.close(); }
});

// (c2) an empty task string and a task string over the 300-character limit are also rejected with 400 before any claim runs.
test('(c2) empty or over-length task returns 400 and reaches no claim function', async () => {
  const s = await start({ claimNamed: () => ({ task: { id: 'N' } }) });
  try {
    for (const bad of ['', 'x'.repeat(301)]) {
      const r = await s.post({ id: 'grimm', task: bad });
      assert.equal(r.status, 400, `task of length ${bad.length} is refused`);
      assert.equal(r.body.ok, false);
    }
    assert.equal(s.calls.next, 0);
    assert.equal(s.calls.named.length, 0);
  } finally { await s.close(); }
});

// (d) an unnamed claim still lends task A through claimNext.
test('(d) unnamed claim still lends task A', async () => {
  const s = await start({ claimNamed: () => null, claimNextTask: { id: 'A' } });
  try {
    const r = await s.post({ id: 'grimm' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task.id, 'A');
    assert.equal(s.calls.next, 1);
    assert.equal(s.calls.named.length, 0);
  } finally { await s.close(); }
});

// (e) docs/agents/nodes.md states that a named claim never leases a different task; the sentence must stay in the doc.
test('(e) nodes.md states that a named claim never leases a different task', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agents', 'nodes.md'), 'utf8');
  assert.ok(doc.includes('it never leases a different task'), 'the named-claim sentence is in docs/agents/nodes.md');
});
