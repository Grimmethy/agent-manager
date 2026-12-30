'use strict';

// The lease of a model call is keyed by the endpoint it goes to (endpointLeaseKey). Stub servers and temporary instances folders only; the real model is never called.
// Run: node --test src/ollama-http-endpoint-lease.test.js

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { endpointLeaseKey } = require('./ollama-http.js');

test('an endpoint has one key: loopback names are the own endpoint, another host or port is another key', () => {
  for (const url of ['http://127.0.0.1:11434/api/generate', 'http://localhost:11434/api/chat']) assert.equal(endpointLeaseKey(url, {}), 'ollama-localhost-11434');
  assert.equal(endpointLeaseKey('http://100.64.0.9:11434/api/chat', {}), 'ollama-100.64.0.9-11434');
  assert.equal(endpointLeaseKey('http://127.0.0.1:7450/api/generate', {}), 'ollama-localhost-7450');
  assert.equal(endpointLeaseKey('http://127.0.0.1:11434/x', { OLLAMA_URL: 'http://100.64.0.9:11434' }), 'ollama-localhost-11434');
  assert.equal(endpointLeaseKey('http://100.64.0.9:11434/x', { OLLAMA_URL: 'http://100.64.0.9:11434' }), 'ollama-100.64.0.9-11434');
  assert.equal(endpointLeaseKey('http://localhost:11434/x', { AGENT_MANAGER_INSTANCE_ID: 'worker-once7' }), 'ollama-localhost-11434-worker-once7');
});

// Two child processes hold a call of `ms` each; the servers report how many requests were open at once.
async function peak({ same, nested = false, outer = 'draft' }) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-'));
  fs.mkdirSync(path.join(pipe, 'instances'));
  let open = 0; let most = 0; let served = 0;
  const serve = () => new Promise((done) => { const s = http.createServer((q, r) => {
    open += 1; most = Math.max(most, open); q.resume();
    setTimeout(() => { open -= 1; served += 1; r.setHeader('content-type', 'application/json'); r.end('{"response":"ok"}'); }, 1500);
  }).listen(0, '127.0.0.1', () => done(s)); });
  const servers = [await serve(), await serve()];
  const code = `const { postJson, endpointLeaseKey } = require(${JSON.stringify(path.join(__dirname, 'ollama-http.js'))});
    const call = () => postJson(process.argv[1], { model: 'stub' }, 20000);
    const run = process.argv[2] === 'nested' ? () => require(${JSON.stringify(path.join(__dirname, 'gpu-arbiter.js'))}).withGpu(process.env.AGENT_MANAGER_INSTANCES_DIR, { cls: '${outer}', model: 'stub', lockKey: endpointLeaseKey(process.argv[1]) }, call) : call;
    run().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });`;
  const child = (i) => new Promise((done) => {
    const port = servers[same ? 0 : i].address().port;
    const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pipe, AGENT_MANAGER_INSTANCES_DIR: path.join(pipe, 'instances'), OLLAMA_URL: `http://127.0.0.1:${port}`, AGENT_MANAGER_LEASE_CLASS: 'review', SINGLE_FLIGHT_LOCK_TIMEOUT_SECS: '15' };
    delete env.NODE_TEST_CONTEXT;
    let err = ''; const c = spawn(process.execPath, ['-e', code, `http://127.0.0.1:${port}/api/generate`, nested ? 'nested' : ''], { env });
    c.stderr.on('data', (d) => { err += d; }); c.on('close', (status) => done({ status, err }));
  });
  const ends = await Promise.all(nested ? [child(0)] : [child(0), child(1)]);
  servers.forEach((s) => s.close());
  fs.rmSync(pipe, { recursive: true, force: true });
  for (const e of ends) assert.equal(e.status, 0, e.err);
  return { most, served };
}

test('calls to two endpoints run at the same time', async () => { assert.deepEqual(await peak({ same: false }), { most: 2, served: 2 }); });
test('calls to one endpoint run one after the other', async () => { assert.deepEqual(await peak({ same: true }), { most: 1, served: 2 }); });
test('a call inside its own process lease for the endpoint does not wait for itself, also when the outer lease has the lower class', async () => {
  for (const outer of ['review', 'audit']) assert.deepEqual(await peak({ same: true, nested: true, outer }), { most: 1, served: 1 }, outer);
});

test('a call inside its own process lease does not wait behind a chat that waits for that lease', async () => {
  const { withGpu } = require('./gpu-arbiter.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-'));
  const waiter = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)']);
  const before = process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
  process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = '3';
  try {
    const got = await withGpu(dir, { cls: 'audit', model: 'stub', lockKey: 'k' }, async () => {
      const queue = path.join(dir, fs.readdirSync(dir).find((n) => n.startsWith('.gpu-tickets')));
      fs.writeFileSync(path.join(queue, `0000000000000001.${waiter.pid}.aaaaaaaa.json`), JSON.stringify({ pid: waiter.pid, cls: 'interactive', holding: false, startedAt: new Date().toISOString() }));
      return withGpu(dir, { cls: 'review', model: 'stub', lockKey: 'k' }, async () => 'answered');
    });
    assert.equal(got, 'answered');
  } finally {
    waiter.kill();
    if (before === undefined) delete process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS; else process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a chat that clears the line leaves the lease of one model call alone', async () => {
  const { cancelBelow } = require('./gpu-arbiter.js');
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-'));
  const instances = path.join(pipe, 'instances');
  fs.mkdirSync(instances);
  let asked; const inFlight = new Promise((done) => { asked = done; });
  const server = http.createServer((q, r) => { q.resume(); asked(); setTimeout(() => r.end('{"response":"ok"}'), 3000); });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pipe, AGENT_MANAGER_INSTANCES_DIR: instances, OLLAMA_URL: url, AGENT_MANAGER_LEASE_CLASS: 'review' };
  delete env.NODE_TEST_CONTEXT;
  const caller = spawn(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, 'ollama-http.js'))}).postJson(process.argv[1], { model: 'stub' }, 20000).then(() => process.exit(0), () => process.exit(1))`, `${url}/api/generate`], { env, stdio: 'ignore' });
  const ended = new Promise((done) => caller.on('close', (status, signal) => done({ status, signal })));
  try {
    await inFlight;
    assert.deepEqual(cancelBelow(instances, endpointLeaseKey(url, { OLLAMA_URL: url }), 'interactive'), []);
    assert.deepEqual(await ended, { status: 0, signal: null });
  } finally {
    caller.kill(); server.close(); fs.rmSync(pipe, { recursive: true, force: true });
  }
});
