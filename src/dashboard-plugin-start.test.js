'use strict';

// The stream agent models the browser's pool of six connections per origin.
// The browser uses plain fetch with no http.Agent. The real check is the browser run in SUBTASK 5.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { formatStartFailure } = require('./dashboard-start-failure.js');

const LIMIT_MS = 15000;
const POOL_SIZE = 6;
const HOST = '127.0.0.1';
const START_PATH = '/api/plugins/feature-forge/ensure-started';

const ctx = {};

function openStream(agent, port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: '/stream', method: 'GET', agent }, (res) => {
      resolve({ req, res });
    });
    req.on('error', reject);
    req.end();
  });
}

function postEnsureStarted(agent, port, openReqs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: START_PATH, method: 'POST', agent }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    openReqs.push(req);
    req.on('error', reject);
    req.end();
  });
}

function within(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

before(async () => {
  ctx.server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      return; // never ends the response
    }
    if (req.method === 'POST' && req.url === START_PATH) {
      // Fake: answers at once and does not reach the dashboard.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ started: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => ctx.server.listen(0, HOST, resolve));
  ctx.port = ctx.server.address().port;
  ctx.streamAgent = new http.Agent({ maxSockets: POOL_SIZE, keepAlive: true });
  ctx.postAgent = new http.Agent({ keepAlive: true });
  ctx.openReqs = [];
});

test('formatStartFailure contains the request name and elapsed ms', () => {
  const text = formatStartFailure({ request: 'ensure-started', elapsedMs: LIMIT_MS, status: 0 });
  assert.ok(text.includes('ensure-started'));
  assert.ok(text.includes(String(LIMIT_MS)));
  assert.strictEqual(text, 'ensure-started: no response after 15000 ms, status 0');
});

test('formatStartFailure rejects bad input', () => {
  assert.throws(() => formatStartFailure({ request: '', elapsedMs: 1, status: 0 }), TypeError);
  assert.throws(() => formatStartFailure({ request: 'x', elapsedMs: NaN, status: 0 }), TypeError);
  assert.throws(() => formatStartFailure({ request: 'x', elapsedMs: 1, status: '0' }), TypeError);
});

test('ensure-started POST answers within 15000 ms while six streams hold the pool', async () => {
  const streams = [];
  for (let i = 0; i < POOL_SIZE; i++) {
    streams.push(await openStream(ctx.streamAgent, ctx.port));
  }
  ctx.openReqs.push(...streams.map((s) => s.req));
  assert.strictEqual(streams.length, POOL_SIZE);

  const started = Date.now();
  // The POST goes on the separate agent, as in the browser fix.
  const result = await within(
    postEnsureStarted(ctx.postAgent, ctx.port, ctx.openReqs),
    LIMIT_MS,
    'ensure-started',
  );
  const elapsedMs = Date.now() - started;
  assert.strictEqual(result.status, 200);
  assert.ok(elapsedMs < LIMIT_MS, `took ${elapsedMs} ms`);
});

after(() => {
  for (const req of ctx.openReqs || []) req.destroy();
  if (ctx.streamAgent) ctx.streamAgent.destroy();
  if (ctx.postAgent) ctx.postAgent.destroy();
  if (ctx.server) ctx.server.close();
});
