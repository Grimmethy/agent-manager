'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes

// `scripts/review-runner.sh <instance> --once` with an EMPTY home review/ queue must borrow one review from another registered
// project (the pool walk the daemon uses), review it, and exit 10. Runs the real script as a subprocess against temp fixtures and a
// local stub model server. Nothing touches live projects or a live model.
// Run: timeout 900 node --test src/review-runner-once-borrow.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const RUNNER = path.join(__dirname, '..', 'scripts', 'review-runner.sh');
const HOME_ID = 'borrow-home';
const OTHER_ID = 'borrow-other';
const BORROW_MSG = 'borrowing a tick from';

// ---- fixtures ----
function record(id) {
  return {
    id, source: 'adhoc', domain: 'adhoc', title: 'borrow ' + id,
    implementResponse: 'Changed a.txt from old to new as the task asked:\n```\nnew\n```\nThe file now holds the new value and nothing else in the repository was touched.',
    rawDiff: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n',
    reviewFailureCount: 0, reviewInfraRequeueCount: 0, history: [],
  };
}

function makePipe(dir) {
  for (const d of ['review', 'blocked', 'pending', 'done', 'approved']) fs.mkdirSync(path.join(dir, 'queue', d), { recursive: true });
  fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
  const dom = { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' };
  fs.writeFileSync(path.join(dir, 'task-domains.json'), JSON.stringify({ default: dom, adhoc: dom }));
}

function putReview(pipe, id) {
  fs.writeFileSync(path.join(pipe, 'queue', 'review', `${id}.json`), JSON.stringify(record(id), null, 2));
}

// Which queue folder holds this record now, or null.
function locate(pipe, id) {
  for (const d of ['review', 'blocked', 'approved', 'pending', 'done']) {
    if (fs.existsSync(path.join(pipe, 'queue', d, `${id}.json`))) return d;
  }
  return null;
}

// homeWork / otherWork: whether each pipeline starts with a waiting review record.
function sandbox({ homeWork, otherWork }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-borrow-'));
  const home = path.join(root, 'home'), homeRepo = path.join(root, 'home-repo');
  const other = path.join(root, 'other'), otherRepo = path.join(root, 'other-repo');
  for (const d of [homeRepo, otherRepo]) fs.mkdirSync(d, { recursive: true });
  makePipe(home);
  makePipe(other);
  if (homeWork) putReview(home, HOME_ID);
  if (otherWork) putReview(other, OTHER_ID);
  const projectsFile = path.join(root, 'projects.json');
  fs.writeFileSync(projectsFile, JSON.stringify([{ label: 'other', repoRoot: otherRepo, pipelineDir: other, pool: true }]));
  return { root, home, homeRepo, other, projectsFile };
}

// ---- stub model server: answers the liveness probe, then approves every review call ----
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

// ---- run the real script ----
function runOnce(sb, url, extraEnv = {}, timeoutMs = 240000) {
  return new Promise((resolve) => {
    const child = spawn('bash', [RUNNER, 'reviewer-borrow', '--once'], {
      env: {
        ...process.env,
        HOME: sb.root,
        LOG_DIR: path.join(sb.root, 'logs'), HOME_LOGS: path.join(sb.root, 'logs'),
        AGENT_MANAGER_REPO_ROOT: sb.homeRepo,
        AGENT_MANAGER_PIPELINE_DIR: sb.home,
        AGENT_MANAGER_INSTANCES_DIR: path.join(sb.home, 'instances'),
        AGENT_MANAGER_PROJECTS_PATH: sb.projectsFile,
        AGENT_MANAGER_POOL_STATE_PATH: path.join(sb.root, 'pool-state.json'),
        AGENT_MANAGER_PREMIUM_REACH: 'false',
        AGENT_MANAGER_CRITICAL_REACH: 'false',
        AGENT_MANAGER_POOL_BORROW: 'true',
        MODEL_URL: url, OLLAMA_URL: url,
        QUEUE_SNAPSHOT_FILE: path.join(sb.root, 'snap.json'),
        ...extraEnv,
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

// ---- cases ----
test('home review/ empty, only another project has a waiting review: --once borrows it, reviews it, exits 10', { timeout: 300000 }, async () => {
  const sb = sandbox({ homeWork: false, otherWork: true });
  const stub = await approvingStub();
  try {
    const r = await runOnce(sb, stub.url);
    assert.equal(r.code, 10, r.out);
    assert.ok(r.out.includes(BORROW_MSG), 'no borrow was made:\n' + r.out);
    assert.notEqual(locate(sb.other, OTHER_ID), 'review', 'the other project review was not reviewed:\n' + r.out);
  } finally { stub.server.close(); }
});

test('home review/ holds a waiting review: --once reviews the home record and does not borrow', { timeout: 300000 }, async () => {
  const sb = sandbox({ homeWork: true, otherWork: true });
  const stub = await approvingStub();
  try {
    const r = await runOnce(sb, stub.url);
    assert.equal(r.code, 10, r.out);
    assert.ok(!r.out.includes(BORROW_MSG), 'borrowed although home had work:\n' + r.out);
    assert.equal(locate(sb.other, OTHER_ID), 'review', 'the other project record was touched');
    assert.notEqual(locate(sb.home, HOME_ID), 'review', r.out);
  } finally { stub.server.close(); }
});

test('AGENT_MANAGER_POOL_BORROW=false: empty home, other project has work: --once does not borrow and exits 0', { timeout: 300000 }, async () => {
  const sb = sandbox({ homeWork: false, otherWork: true });
  const stub = await approvingStub();
  try {
    const r = await runOnce(sb, stub.url, { AGENT_MANAGER_POOL_BORROW: 'false' });
    assert.equal(r.code, 0, r.out);
    assert.ok(!r.out.includes(BORROW_MSG), r.out);
    assert.equal(locate(sb.other, OTHER_ID), 'review', 'the other project record was reviewed');
  } finally { stub.server.close(); }
});

test('a borrowed child (AGENT_MANAGER_BORROWED_TICK=true) with an empty home does not borrow again: exits 0, nothing reviewed', { timeout: 300000 }, async () => {
  const sb = sandbox({ homeWork: false, otherWork: true });
  const stub = await approvingStub();
  try {
    const r = await runOnce(sb, stub.url, { AGENT_MANAGER_BORROWED_TICK: 'true' });
    assert.equal(r.code, 0, r.out);
    assert.ok(!r.out.includes(BORROW_MSG), 'a borrowed child borrowed again:\n' + r.out);
    assert.equal(locate(sb.other, OTHER_ID), 'review', 'the other project record was reviewed');
  } finally { stub.server.close(); }
});
