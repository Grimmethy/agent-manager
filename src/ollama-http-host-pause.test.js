'use strict';
// rx580 FF-3: a lane whose model host is paused (site in use) stops its model call: refused before it is written while the host is paused, and stopped
// in flight the moment the pause lands (src/ollama-http.js hostPausedError / guardHostPause). Every other call is untouched. Talks only to a local test
// server on 127.0.0.1; no real model is ever reached.
// Run: node --test src/ollama-http-host-pause.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

delete process.env.AGENT_MANAGER_PIPELINE_DIR;                  // no GPU arbiter lease around these calls
const ollama = require('./ollama-http.js');
const { hostPausedError, guardHostPause, hostPauseMessage, hostPauseDeps, OLLAMA_ERROR_CODES } = ollama;

const LANE_ENV = { AGENT_MANAGER_INSTANCE_ID: 'worker-rx580', AGENT_MANAGER_LANE_NODE: 'grimm', OLLAMA_URL: 'http://10.0.0.2:11434' };
const paused = { hostPause: () => ({ node: 'grimm' }) };
const quiet = { hostPause: () => null };

test('the message names the node and is the text scripts/local-worker.sh matches', () => {
  assert.equal(hostPauseMessage('grimm'), 'lane host grimm is paused (site in use): model call stopped');
  assert.match(hostPauseMessage('grimm'), /lane host [a-z0-9][a-z0-9-]* is paused \(site in use\): model call stopped/);
});

test('hostPausedError: a lane calling its own model while the host is paused gets a tagged connection error', () => {
  const e = hostPausedError('http://10.0.0.2:11434/api/chat', LANE_ENV, paused);
  assert.equal(e.message, hostPauseMessage('grimm'));
  assert.equal(e.code, OLLAMA_ERROR_CODES.CONNECTION_ERROR);
  assert.equal(e.hostPaused, true);
  assert.equal(e.node, 'grimm');
});

test('hostPausedError is null when the host is quiet, for another endpoint, for a lane with no node, outside a lane, or with the kill switch', () => {
  assert.equal(hostPausedError('http://10.0.0.2:11434/api/chat', LANE_ENV, quiet), null);
  assert.equal(hostPausedError('http://127.0.0.1:7480/api/chat', LANE_ENV, paused), null, 'another endpoint');
  assert.equal(hostPausedError('http://10.0.0.2:11434/api/chat', { ...LANE_ENV, AGENT_MANAGER_LANE_NODE: '' }, paused), null);
  assert.equal(hostPausedError('http://10.0.0.2:11434/api/chat', { ...LANE_ENV, AGENT_MANAGER_INSTANCE_ID: '' }, paused), null);
  assert.equal(hostPausedError('http://10.0.0.2:11434/api/chat', { ...LANE_ENV, AGENT_MANAGER_HOST_PAUSE_STOPS_CALLS: 'false' }, paused), null);
  assert.equal(hostPausedError('not a url', LANE_ENV, paused), null);
  assert.equal(hostPausedError('http://10.0.0.2:11434/api/chat', LANE_ENV, { hostPause: () => { throw new Error('boom'); } }), null, 'a broken check never breaks a call');
});

test('guardHostPause watches only a lane calling its own model, and its close is safe', () => {
  let watched = 0;
  const deps = { watchHostPause: () => { watched += 1; return { close() { throw new Error('already'); } }; } };
  guardHostPause('http://127.0.0.1:7480/api/chat', () => {}, LANE_ENV, deps)();
  assert.equal(watched, 0);
  guardHostPause('http://10.0.0.2:11434/api/chat', () => {}, LANE_ENV, deps)();
  assert.equal(watched, 1);
  assert.doesNotThrow(guardHostPause('http://10.0.0.2:11434/api/chat', () => {}, LANE_ENV, { watchHostPause: () => { throw new Error('x'); } }));
});

function withLaneEnv(url, fn) {
  const keys = ['AGENT_MANAGER_INSTANCE_ID', 'AGENT_MANAGER_LANE_NODE', 'OLLAMA_URL', 'AGENT_MANAGER_HOST_PAUSE_STOPS_CALLS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const savedDeps = { ...hostPauseDeps };
  Object.assign(process.env, { AGENT_MANAGER_INSTANCE_ID: 'worker-rx580', AGENT_MANAGER_LANE_NODE: 'grimm', OLLAMA_URL: url });
  delete process.env.AGENT_MANAGER_HOST_PAUSE_STOPS_CALLS;
  return Promise.resolve(fn()).finally(() => {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    Object.assign(hostPauseDeps, savedDeps);
  });
}

function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

test('postJson is refused before anything is written while the host is paused', async () => {
  let hits = 0;
  const s = await server((req, res) => { hits += 1; res.end('{}'); });
  const url = `http://127.0.0.1:${s.address().port}`;
  try {
    await withLaneEnv(url, async () => {
      hostPauseDeps.hostPause = () => ({ node: 'grimm' });
      await assert.rejects(ollama.postJson(`${url}/api/chat`, { model: 'm' }, 5000), (e) => e.hostPaused === true && e.message === hostPauseMessage('grimm'));
      await assert.rejects(ollama.postJsonStream(`${url}/api/chat`, { model: 'm' }, 5000, {}, () => {}), (e) => e.hostPaused === true);
    });
    assert.equal(hits, 0, 'no request reached the model host');
  } finally { s.close(); }
});

test('a postJson call in flight is stopped the moment the host pauses, and the server sees the connection close', async () => {
  let closedOnServer = false;
  let arrived;
  const got = new Promise((r) => { arrived = r; });
  const s = await server((req) => { req.on('close', () => { closedOnServer = true; }); arrived(); /* never answers */ });
  const url = `http://127.0.0.1:${s.address().port}`;
  try {
    await withLaneEnv(url, async () => {
      let trigger = null;
      let closed = 0;
      hostPauseDeps.hostPause = () => null;
      hostPauseDeps.watchHostPause = (node, cb) => { trigger = cb; return { close() { closed += 1; } }; };
      const p = ollama.postJson(`${url}/api/chat`, { model: 'm' }, 30000);
      await got;
      trigger({ node: 'grimm' });
      await assert.rejects(p, (e) => e.hostPaused === true && e.message === hostPauseMessage('grimm') && e.code === OLLAMA_ERROR_CODES.CONNECTION_ERROR);
      assert.equal(closed, 1, 'the watch is closed once the call settles');
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(closedOnServer, true, 'the request was really torn down');
  } finally { s.close(); }
});

test('a streaming call in flight is stopped the same way, even after some lines arrived', async () => {
  let arrived;
  const got = new Promise((r) => { arrived = r; });
  const s = await server((req, res) => { res.writeHead(200); res.write('{"message":{"content":"a"}}\n'); arrived(); /* keeps the stream open */ });
  const url = `http://127.0.0.1:${s.address().port}`;
  try {
    await withLaneEnv(url, async () => {
      let trigger = null;
      hostPauseDeps.hostPause = () => null;
      hostPauseDeps.watchHostPause = (node, cb) => { trigger = cb; return { close() {} }; };
      const lines = [];
      const p = ollama.postJsonStream(`${url}/api/chat`, { model: 'm' }, 30000, {}, (o) => lines.push(o));
      await got;
      await new Promise((r) => setTimeout(r, 50));
      trigger({ node: 'grimm' });
      await assert.rejects(p, (e) => e.hostPaused === true);
    });
  } finally { s.close(); }
});

test('a call that finishes normally closes its watch and returns the answer', async () => {
  const s = await server((req, res) => { res.end('{"ok":true}'); });
  const url = `http://127.0.0.1:${s.address().port}`;
  try {
    await withLaneEnv(url, async () => {
      let closed = 0;
      hostPauseDeps.hostPause = () => null;
      hostPauseDeps.watchHostPause = () => ({ close() { closed += 1; } });
      assert.deepEqual(await ollama.postJson(`${url}/api/chat`, { model: 'm' }, 5000), { ok: true });
      assert.equal(closed, 1);
    });
  } finally { s.close(); }
});
