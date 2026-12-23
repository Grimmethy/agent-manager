'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes

// A reviewer whose model server is unreachable must claim nothing, and a review call that fails because the server cannot be reached
// (EHOSTUNREACH / ECONNREFUSED / ENETUNREACH) must release the claim and count nothing. Temp queue and local fake servers only.
// Run: timeout 300 node --test src/review-reachability.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const RUNNER = path.join(__dirname, '..', 'scripts', 'review-runner.sh');
const TASK_ID = 'reach-1';

// ---- group 1: ordering ----
test('the transport-unreachable branch comes before the generic reviewFailureCount increment', () => {
  const text = fs.readFileSync(RUNNER, 'utf8');
  const branch = text.indexOf("elif printf '%s' \"$review_result\" | node -e");
  const increment = text.indexOf('rec.reviewFailureCount = (rec.reviewFailureCount || 0) + 1');
  assert.ok(branch > 0, 'no transport branch in review-runner.sh');
  assert.ok(increment > 0, 'no generic increment in review-runner.sh');
  assert.ok(branch < increment, 'transport branch must precede the generic increment');
  const mid = text.slice(branch, increment);
  assert.match(mid, /release_current_claim/);
  assert.match(mid, /model server unreachable/);
});

// ---- harness ----
function closedPort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-reach-'));
  const pipe = path.join(root, 'pipe');
  for (const d of ['review', 'blocked', 'pending', 'done', 'approved']) fs.mkdirSync(path.join(pipe, 'queue', d), { recursive: true });
  fs.mkdirSync(path.join(pipe, 'instances'), { recursive: true });
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  const dom = { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' };
  fs.writeFileSync(path.join(pipe, 'task-domains.json'), JSON.stringify({ default: dom, adhoc: dom }));
  const file = path.join(pipe, 'queue', 'review', `${TASK_ID}.json`);
  fs.writeFileSync(file, JSON.stringify({ id: TASK_ID, source: 'adhoc', domain: 'adhoc', title: 'reach', implementResponse: 'Changed a.txt from old to new as the task asked:\n```\nnew\n```\nThe file now holds the new value and nothing else in the repository was touched.', rawDiff: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n', reviewFailureCount: 0, reviewInfraRequeueCount: 0, history: [] }, null, 2));
  return { root, pipe, file };
}

function runRunner(sb, url, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn('bash', [RUNNER, 'reviewer-reach', '--once'], {
      env: {
        ...process.env, HOME: sb.root, LOG_DIR: path.join(sb.root, 'logs'), HOME_LOGS: path.join(sb.root, 'logs'),
        AGENT_MANAGER_REPO_ROOT: path.join(__dirname, '..'), AGENT_MANAGER_PIPELINE_DIR: sb.pipe, AGENT_MANAGER_INSTANCES_DIR: path.join(sb.pipe, 'instances'),
        MODEL_URL: url, OLLAMA_URL: url, QUEUE_SNAPSHOT_FILE: path.join(sb.root, 'snap.json'),
        AGENT_MANAGER_POOL_BORROW: 'false', AGENT_MANAGER_PREMIUM_REACH: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

function state(sb) {
  for (const d of ['review', 'blocked', 'approved', 'pending', 'done']) {
    const p = path.join(sb.pipe, 'queue', d, `${TASK_ID}.json`);
    if (fs.existsSync(p)) return { dir: d, rec: JSON.parse(fs.readFileSync(p, 'utf8')) };
  }
  return { dir: null, rec: null };
}
function claims(sb) {
  const d = path.join(sb.pipe, 'instances', 'review-claims');
  return fs.existsSync(d) ? fs.readdirSync(d) : [];
}
function heartbeat(sb) {
  const p = path.join(sb.pipe, 'instances', 'reviewer-reach.json');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

// ---- group 2: closed port ----
test('a closed model port: nothing is claimed, the item stays in review/, the heartbeat names the address', { timeout: 150000 }, async () => {
  const sb = sandbox();
  const url = `http://127.0.0.1:${await closedPort()}`;
  const r = await runRunner(sb, url);
  const st = state(sb);
  assert.equal(st.dir, 'review', r.out);
  assert.equal(st.rec.reviewFailureCount, 0);
  assert.equal(st.rec.reviewInfraRequeueCount, 0);
  assert.deepEqual(claims(sb), [], 'no claim may be held');
  const hb = heartbeat(sb);
  assert.match(hb, /model server unreachable/, hb + r.out);
  assert.ok(hb.includes(url), hb);
});

// ---- group 3: stub servers ----
// answers the liveness probe (GET /), then on the first POST closes the whole server so the review call fails as ECONNREFUSED/reset
function dyingStub() {
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') { res.writeHead(200); res.end('Ollama is running'); return; }
      req.resume();
      server.close();
      for (const s of sockets) s.destroy();
    });
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('a server that stops answering mid-review: item stays in review/, both counters unchanged, no claim held', { timeout: 200000 }, async () => {
  const sb = sandbox();
  const stub = await dyingStub();
  try {
    const r = await runRunner(sb, stub.url, 180000);
    const st = state(sb);
    assert.equal(st.dir, 'review', r.out);
    assert.equal(st.rec.reviewFailureCount || 0, 0, r.out);
    assert.equal(st.rec.reviewInfraRequeueCount || 0, 0, r.out);
    assert.deepEqual(claims(sb), [], 'no claim may be held');
    assert.match(heartbeat(sb), /model server unreachable/, r.out);
  } finally { stub.server.close(); }
});

// a reachable stub: answers every call with an approving verdict in Ollama's /api/generate and /api/chat shapes
function approvingStub() {
  return new Promise((resolve) => {
    const verdict = JSON.stringify({ verdict: 'APPROVE', approve: true, approved: true, reasons: [], reason: 'ok' });
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') { res.writeHead(200); res.end('Ollama is running'); return; }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'stub', created_at: new Date().toISOString(), response: `APPROVE\n${verdict}`, message: { role: 'assistant', content: `APPROVE\n${verdict}` }, done: true }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('a reachable stub: the item is claimed and reviewed as before (it leaves review/ or is released without a transport hold)', { timeout: 200000 }, async () => {
  const sb = sandbox();
  const stub = await approvingStub();
  try {
    const r = await runRunner(sb, stub.url, 180000);
    assert.doesNotMatch(r.out, /model server unreachable/, r.out);
    assert.doesNotMatch(heartbeat(sb), /model server unreachable/);
    assert.match(r.out, /reviewing reach-1\.json/, r.out);
    assert.deepEqual(claims(sb), [], 'claim released at the end of the pass');
  } finally { stub.server.close(); }
});

// a server that answers GET / with 200 and every POST with the given status and body
function replyStub(status, body) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') { res.writeHead(200); res.end('Ollama is running'); return; }
      req.resume();
      req.on('end', () => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('a 502 whose text quotes ECONNREFUSED is counted, not released uncounted', { timeout: 200000 }, async () => {
  const sb = sandbox();
  const stub = await replyStub(502, JSON.stringify({ error: 'upstream failed: ECONNREFUSED' }));
  try {
    const r = await runRunner(sb, stub.url, 180000);
    const st = state(sb);
    const counted = (st.rec.reviewFailureCount || 0) + (st.rec.reviewInfraRequeueCount || 0);
    assert.ok(counted >= 1, 'the failure must be counted: ' + r.out);
    assert.doesNotMatch(r.out, /model server unreachable/, r.out);
  } finally { stub.server.close(); }
});

test('a passing result whose text holds the word ECONNREFUSED takes the normal path', { timeout: 200000 }, async () => {
  const sb = sandbox();
  const verdict = JSON.stringify({ verdict: 'APPROVE', approve: true, approved: true, reasons: ['ECONNREFUSED was ruled out by the retry path'], reason: 'ECONNREFUSED was ruled out' });
  const stub = await replyStub(200, JSON.stringify({ model: 'stub', response: `APPROVE\n${verdict}`, message: { role: 'assistant', content: `APPROVE\n${verdict}` }, done: true }));
  try {
    const r = await runRunner(sb, stub.url, 180000);
    assert.doesNotMatch(r.out, /model server unreachable/, r.out);
    assert.doesNotMatch(heartbeat(sb), /model server unreachable/);
    assert.match(r.out, /reviewing reach-1\.json/, r.out);
  } finally { stub.server.close(); }
});
