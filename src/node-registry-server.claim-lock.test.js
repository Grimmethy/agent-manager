'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// POST /claim when the dispatch queue lock is busy (src/dispatch-claim.js acquireLock): retried inside the request (CLAIM_LOCK_ATTEMPTS tries, CLAIM_LOCK_WAIT_MS apart),
// then the idle answer with retryAfterSec 5 when it stays busy; any other error is a 500 with one log line.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createServer } = require('./node-registry-server.js');
const { registerNode } = require('./node-registry.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);
const BUSY = 'dispatch queue lock busy: /tmp/none/dispatch-queue.lock';

// claimImpl(callNumber, opts) stands in for claimNext; it returns a result or throws.
async function start(claimImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-claim-lock-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'switch') };
  const { token } = registerNode({ id: 'grimm', address: '127.0.0.1', cores: 4 }, env);
  const calls = { n: 0 };
  const server = createServer({
    env,
    now: () => T0,
    sweep: async () => {},
    notify: async () => {},
    claimNext: (opts) => { calls.n += 1; return claimImpl(calls.n, opts); },
  });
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
  return { token, calls, post, close: () => new Promise((r) => server.close(r)) };
}

// Collects console.error lines while a test runs.
function captureErrors() {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  return { lines, restore: () => { console.error = orig; } };
}

test('a lock held for one attempt and then released: the claim succeeds in one request', async () => {
  const s = await start((n) => (n === 1 ? (() => { throw new Error(BUSY); })() : { task: { id: 'T1' }, lease: null, repo: 'r' }));
  try {
    const r = await s.post({ id: 'grimm' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task.id, 'T1');
    assert.equal(s.calls.n, 2, 'one busy try, then the claim that succeeds');
  } finally { await s.close(); }
});

test('a lock that stays held: the idle answer with retryAfterSec 5, never a 500, after exactly 4 tries', async () => {
  const s = await start(() => { throw new Error(BUSY); });
  try {
    const started = Date.now();
    const r = await s.post({ id: 'grimm' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task, null);
    assert.equal(r.body.retryAfterSec, 5);
    assert.equal(s.calls.n, 4, 'CLAIM_LOCK_ATTEMPTS tries in all');
    assert.ok(Date.now() - started < 5000, 'the wait stays well under the 30 s node limit');
  } finally { await s.close(); }
});

test('any other error: HTTP 500 and one log line that names the error, with no token and no request body', async () => {
  const s = await start(() => { throw new Error('disk on fire'); });
  const cap = captureErrors();
  try {
    const r = await s.post({ id: 'grimm', pad: 'SECRETBODY' });
    assert.equal(r.status, 500);
    assert.equal(r.body.error, 'internal error');
    const lines = cap.lines.filter((l) => l.includes('node-registry: POST /claim'));
    assert.equal(lines.length, 1, 'exactly one log line for the failed request');
    assert.match(lines[0], /disk on fire/);
    assert.ok(!lines[0].includes(s.token), 'no token in the log line');
    assert.ok(!lines[0].includes('SECRETBODY'), 'no request body in the log line');
    assert.equal(s.calls.n, 1, 'a non-busy error is not retried');
  } finally { cap.restore(); await s.close(); }
});
