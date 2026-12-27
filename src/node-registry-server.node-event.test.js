'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// POST /event node events of src/node-registry-server.js (FF-2/2e): 'shutting-down' needs no taskId, task events still do, unknown events are refused,
// and the announcement is named in claim replies until the announcing node is heard from again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createServer } = require('./node-registry-server.js');
const { registerNode } = require('./node-registry.js');

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

async function start(t, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-event-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'switch') };
  const a = registerNode({ id: 'node-a', address: '127.0.0.1', cores: 4 }, env).token;
  const b = registerNode({ id: 'node-b', address: '127.0.0.1', cores: 4 }, env).token;
  const server = createServer({ env, now: () => T0, pipelineDirs: [], claimNext: () => null, settleExpired: async () => ({ merged: [], renewed: [], released: [], blocked: [], failed: [] }), settleAskNode: async () => null, ...deps });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;
  const post = (urlPath, body, token) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  return { post, a, b };
}

test('shutting-down without taskId is accepted and recorded as a node event', async (t) => {
  const seen = [];
  const taskEvents = [];
  const { post, a } = await start(t, { recordNodeEvent: (e) => { seen.push(e); }, recordEvent: (e) => { taskEvents.push(e); } });
  const r = await post('/event', { id: 'node-a', event: 'shutting-down' }, a);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 'node-a');
  assert.equal(seen[0].event, 'shutting-down');
  assert.equal(taskEvents.length, 0);
});

test('a task event without taskId is still refused', async (t) => {
  const { post, a } = await start(t, { recordEvent: () => {} });
  const r = await post('/event', { id: 'node-a', event: 'drafted' }, a);
  assert.equal(r.status, 400);
});

test('an unknown event is refused', async (t) => {
  const { post, a } = await start(t, { recordEvent: () => {} });
  const r = await post('/event', { id: 'node-a', taskId: 't1', event: 'exploded' }, a);
  assert.equal(r.status, 400);
});

test('a bad token on shutting-down is refused like any node route', async (t) => {
  const { post } = await start(t, {});
  const r = await post('/event', { id: 'node-a', event: 'shutting-down' }, 'wrong');
  assert.equal(r.status, 401);
});

test('claim replies to other nodes name the shutdown until the announcing node is heard from again', async (t) => {
  const { post, a, b } = await start(t, {});
  await post('/event', { id: 'node-a', event: 'shutting-down' }, a);
  const first = await post('/claim', { id: 'node-b' }, b);
  assert.equal(first.status, 200);
  assert.equal(first.body.shuttingDown.id, 'node-a');
  await post('/claim', { id: 'node-a' }, a);
  const second = await post('/claim', { id: 'node-b' }, b);
  assert.equal(second.body.shuttingDown, undefined);
});
