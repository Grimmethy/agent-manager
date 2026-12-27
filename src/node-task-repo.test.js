'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A node drafts each task in the node's own checkout of the task's repo (2026-12-10: grimm drafted pipeline-ops and grillbot tasks in its
// agent-manager checkout with the real repo read-only, and agent-manager tasks from a week-old base).
//   src/node-pull.js stores the path ensureRepo returned on the record as nodeRepoPath;
//   scripts/local-worker.sh process_drafting_file sets AGENT_MANAGER_REPO_ROOT to it (local -x) for that task, on a node only.
// The worker part is run for real: the snippet between its two marker comments is executed by bash with temporary git repos.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { pullOnce } = require('./node-pull.js');

const WORKER = path.join(__dirname, '..', 'scripts', 'local-worker.sh');

function snippet() {
  const lines = fs.readFileSync(WORKER, 'utf8').split('\n');
  const start = lines.findIndex((l) => l.includes('On a node (src/node-pull.js), the record names'));
  const end = lines.findIndex((l, i) => i > start && l.includes('(end of the node checkout override)'));
  assert.ok(start > 0 && end > start, 'the override snippet and its end marker are in scripts/local-worker.sh');
  return lines.slice(start, end + 1).join('\n');
}

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-task-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return dir;
}

// Runs process_drafting_file's override inside a function, then reports the root a child process sees and the root after the function returns.
function runOverride(t, record, env = {}) {
  const dir = tmp(t);
  const wpath = path.join(dir, 'task.json');
  fs.writeFileSync(wpath, JSON.stringify(record));
  const script = [
    'set -u',
    'f() {',
    '  local wpath="$1"',
    '  local task_id="t1"',
    snippet(),
    '  bash -c \'echo "child=$AGENT_MANAGER_REPO_ROOT"\'',
    '}',
    'f "$1"',
    'echo "after=$AGENT_MANAGER_REPO_ROOT"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script, 'bash', wpath], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, AGENT_MANAGER_REPO_ROOT: '/lane/root', INSTANCE_ID: 'w1', LOG_FILE: path.join(dir, 'log'), ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  const out = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split('=')));
  return { ...out, log: fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8') : '' };
}

test('on a node, a task with nodeRepoPath is drafted in that checkout, and only inside process_drafting_file', (t) => {
  const repo = gitRepo(path.join(tmp(t), 'agent-manager-pipeline-ops'));
  const out = runOverride(t, { id: 't1', nodeRepoPath: repo }, { AGENT_MANAGER_NODE_ID: 'grimm' });
  assert.equal(out.child, repo);
  assert.equal(out.after, '/lane/root');
  assert.match(out.log, /drafting in the node checkout/);
});

test('a worker that is not a node keeps its lane root even when the record carries a nodeRepoPath (records shipped back to wok)', (t) => {
  const repo = gitRepo(path.join(tmp(t), 'some-repo'));
  const out = runOverride(t, { id: 't1', nodeRepoPath: repo }, {});
  assert.equal(out.child, '/lane/root');
});

test('a missing or non-git nodeRepoPath, or none at all, keeps the lane root', (t) => {
  const plain = path.join(tmp(t), 'not-a-repo');
  fs.mkdirSync(plain);
  for (const record of [{ id: 't1', nodeRepoPath: plain }, { id: 't1', nodeRepoPath: '/does/not/exist' }, { id: 't1' }, { id: 't1', nodeRepoPath: 7 }]) {
    const out = runOverride(t, record, { AGENT_MANAGER_NODE_ID: 'grimm' });
    assert.equal(out.child, '/lane/root', JSON.stringify(record));
  }
});

async function claimServer(t, body) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((done) => server.close(done)));
  return 'http://127.0.0.1:' + server.address().port + '/claim';
}

function nodeEnv(t, url) {
  const root = tmp(t);
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'adhoc'), { recursive: true });
  const tokenFile = path.join(root, 'token');
  fs.writeFileSync(tokenFile, 'tok\n', { mode: 0o600 });
  return { pipelineDir, env: { HOME: root, AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_PIPELINE_DIR: pipelineDir, AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile, AGENT_MANAGER_CLAIM_URL: url } };
}

const readAdhoc = (pipelineDir, id) => JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'adhoc', `${id}.json`), 'utf8'));

test('node-pull stores the checkout ensureRepo returned as nodeRepoPath', async (t) => {
  const url = await claimServer(t, { ok: true, task: { id: 'n1' }, repo: { remoteUrl: 'https://github.com/o/the-repo.git' } });
  const { pipelineDir, env } = nodeEnv(t, url);
  await pullOnce({ env, deps: { ensureRepo: async () => ({ ok: true, path: '/workspace/GitHub/the-repo' }), log: () => {} } });
  assert.equal(readAdhoc(pipelineDir, 'n1').nodeRepoPath, '/workspace/GitHub/the-repo');
});

test('node-pull drops a nodeRepoPath carried on the claimed task when ensureRepo returns no path', async (t) => {
  const url = await claimServer(t, { ok: true, task: { id: 'n2', nodeRepoPath: '/stale/from/an/earlier/claim' }, repo: { remoteUrl: 'https://github.com/o/r.git' } });
  const { pipelineDir, env } = nodeEnv(t, url);
  await pullOnce({ env, deps: { ensureRepo: async () => undefined, log: () => {} } });
  assert.equal('nodeRepoPath' in readAdhoc(pipelineDir, 'n2'), false);
});
