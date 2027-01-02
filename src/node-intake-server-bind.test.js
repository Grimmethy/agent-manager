'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { listenWithRetry } = require('./node-intake-server.js');

// Fake server: listen() emits the next scripted error code, or 'listening' when the script is empty. It never opens a socket.
function fakeServer(script) {
  const server = new EventEmitter();
  server.listenCalls = [];
  server.listen = (port, host) => {
    server.listenCalls.push([port, host]);
    const code = script.length ? script.shift() : null;
    if (code) server.emit('error', Object.assign(new Error(code), { code }));
    else server.emit('listening');
  };
  return server;
}

// Injected timers: record each delay and queue the callback so the test runs it by hand.
function fakeTimers() {
  const queue = [];
  const delays = [];
  return {
    queue,
    delays,
    setTimeout: (fn, ms) => { delays.push(ms); queue.push(fn); },
  };
}

async function flush() {
  await new Promise((r) => setImmediate(r));
}

async function runAll(timers) {
  while (timers.queue.length) {
    const next = timers.queue.shift();
    next();
    await flush();
  }
  await flush();
}

function harness(script, { registryUrl = 'http://registry.invalid:7471/heartbeat' } = {}) {
  const server = fakeServer(script);
  const timers = fakeTimers();
  const states = [];
  const posts = [];
  const logs = [];
  const exits = [];
  const registry = { post: async (url, payload) => { posts.push({ url, payload }); } };
  listenWithRetry({
    server, host: '192.0.2.30', port: 7472, timers, registry, registryUrl,
    writeState: (s) => states.push(s),
    log: (m) => logs.push(m),
    exit: (c) => exits.push(c),
    now: () => new Date('2027-01-01T00:00:00.000Z'),
  });
  return { server, timers, states, posts, logs, exits, run: () => runAll(timers) };
}

test('one EADDRNOTAVAIL then success retries after 5 s and reports nothing', async () => {
  const h = harness(['EADDRNOTAVAIL']);
  await h.run();
  assert.deepEqual(h.timers.delays, [5000]);
  assert.equal(h.server.listenCalls.length, 2);
  assert.equal(h.states.at(-1).status, 'listening');
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.exits, []);
});

test('twelve EADDRNOTAVAIL failures end in bind-failed, one report, exit 1', async () => {
  const h = harness(Array(12).fill('EADDRNOTAVAIL'));
  await h.run();
  assert.equal(h.server.listenCalls.length, 12);
  assert.deepEqual(h.timers.delays, Array(11).fill(5000));
  assert.equal(h.states.at(-1).status, 'bind-failed');
  assert.deepEqual(h.exits, [1]);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].payload.status, 'bind-failed');
});

test('eleven EADDRNOTAVAIL failures then success binds on the 12th attempt and reports nothing', async () => {
  const h = harness(Array(11).fill('EADDRNOTAVAIL'));
  await h.run();
  assert.equal(h.server.listenCalls.length, 12);
  assert.deepEqual(h.timers.delays, Array(11).fill(5000));
  assert.equal(h.states.at(-1).status, 'listening');
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.exits, []);
});

test('EADDRINUSE is not retried: one attempt, no timer, no report, exit 1', async () => {
  const h = harness(['EADDRINUSE']);
  await h.run();
  assert.equal(h.server.listenCalls.length, 1);
  assert.deepEqual(h.timers.delays, []);
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.exits, [1]);
});

test('every listen call uses the configured host and port', async () => {
  const h = harness(Array(3).fill('EADDRNOTAVAIL'));
  await h.run();
  assert.equal(h.server.listenCalls.length, 4);
  for (const call of h.server.listenCalls) assert.deepEqual(call, [7472, '192.0.2.30']);
});

test('report payload has exactly host, port, status and timestamp', async () => {
  const h = harness(Array(12).fill('EADDRNOTAVAIL'));
  await h.run();
  assert.equal(h.posts.length, 1);
  assert.deepEqual(Object.keys(h.posts[0].payload).sort(), ['host', 'port', 'status', 'timestamp']);
  assert.deepEqual(h.posts[0].payload, { host: '192.0.2.30', port: 7472, status: 'bind-failed', timestamp: '2027-01-01T00:00:00.000Z' });
  assert.equal(h.posts[0].url, 'http://registry.invalid:7471/heartbeat');
});

test('no registry URL: nothing is posted, state stays bind-failed, exit 1', async () => {
  const h = harness(Array(12).fill('EADDRNOTAVAIL'), { registryUrl: '' });
  await h.run();
  assert.equal(h.posts.length, 0);
  assert.equal(h.states.at(-1).status, 'bind-failed');
  assert.deepEqual(h.exits, [1]);
});

test('another bind error is not retried: one attempt, no timer, exit 1', async () => {
  const h = harness(['EACCES']);
  await h.run();
  assert.equal(h.server.listenCalls.length, 1);
  assert.deepEqual(h.timers.delays, []);
  assert.deepEqual(h.exits, [1]);
});
