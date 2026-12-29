'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { requeueBlockedTask } = require('../src/chat-task-requeue.js');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

// A temp repo: master holds a base commit (also set as origin/master); agent/feature adds one line.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'requeue-test-repo-'));
  git(dir, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'update-ref', 'refs/remotes/origin/master', git(dir, 'rev-parse', 'HEAD'));
  git(dir, 'checkout', '-q', '-b', 'agent/feature');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\nchanged\n');
  git(dir, 'commit', '-q', '-am', 'change');
  const head = git(dir, 'rev-parse', 'agent/feature');
  git(dir, 'checkout', '-q', 'master');
  return { dir, head };
}

function makePipeline(record) {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'requeue-test-pipe-'));
  const doneDir = path.join(pipelineDir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, `${record.id}.json`), JSON.stringify(record, null, 2));
  return pipelineDir;
}

function doneRecord(id, branch) {
  const history = [];
  if (branch) history.push({ stage: 'applied', at: '2026-12-01T00:00:00.000Z', detail: branch });
  return {
    id, title: 'Requeue test', source: 'test', domain: 'test', status: 'done',
    promptContext: { rawText: 'Files: a.txt\nChange the file.' }, history,
  };
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('done task with a branch pins head, diff and keep ref before the remote delete', async () => {
  const repo = makeRepo();
  const pipe = makePipeline(doneRecord('T-1', 'agent/feature'));
  const donePath = path.join(pipe, 'queue', 'done', 'T-1.json');
  const calls = [];
  let seenAtDelete = null;
  const res = await requeueBlockedTask(pipe, repo.dir, 'T-1', {
    state: 'done',
    deleteRemoteBranch: (root, branch) => {
      calls.push(branch);
      seenAtDelete = readJson(donePath);
    },
  });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(calls, ['agent/feature']);
  assert.strictEqual(seenAtDelete.headCommit, repo.head);
  assert.match(seenAtDelete.priorPartialDiff, /\+changed/);
  assert.strictEqual(seenAtDelete.keepRef, 'refs/keep/T-1');
  assert.strictEqual(git(repo.dir, 'rev-parse', 'refs/keep/T-1'), repo.head);
  const pending = readJson(path.join(pipe, 'queue', 'pending', 'T-1.json'));
  assert.strictEqual(pending.headCommit, repo.head);
  assert.match(pending.priorPartialDiff, /\+changed/);
  assert.strictEqual(pending.keepRef, 'refs/keep/T-1');
  assert.strictEqual(fs.existsSync(donePath), false);
});

test('a branch that cannot be captured is not deleted and the record stays in done/', async () => {
  const repo = makeRepo();
  const pipe = makePipeline(doneRecord('T-2', 'agent/missing'));
  const donePath = path.join(pipe, 'queue', 'done', 'T-2.json');
  let called = false;
  const res = await requeueBlockedTask(pipe, repo.dir, 'T-2', {
    state: 'done',
    deleteRemoteBranch: () => { called = true; },
  });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /capture failed/);
  assert.strictEqual(called, false);
  assert.strictEqual(fs.existsSync(donePath), true);
  assert.strictEqual(fs.existsSync(path.join(pipe, 'queue', 'pending', 'T-2.json')), false);
});

test('a keep ref that cannot be written is not deleted and the record stays in done/', async () => {
  const repo = makeRepo();
  // A plain file where refs/keep should be a directory makes update-ref fail.
  fs.writeFileSync(path.join(repo.dir, '.git', 'refs', 'keep'), 'blocker\n');
  const pipe = makePipeline(doneRecord('T-3', 'agent/feature'));
  const donePath = path.join(pipe, 'queue', 'done', 'T-3.json');
  let called = false;
  const res = await requeueBlockedTask(pipe, repo.dir, 'T-3', {
    state: 'done',
    deleteRemoteBranch: () => { called = true; },
  });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /keep ref write failed/);
  assert.strictEqual(called, false);
  assert.strictEqual(fs.existsSync(donePath), true);
  assert.strictEqual(fs.existsSync(path.join(pipe, 'queue', 'pending', 'T-3.json')), false);
});

test('a done task with no branch requeues with the same fields as before', async () => {
  const repo = makeRepo();
  const pipe = makePipeline(doneRecord('T-4', null));
  let called = false;
  const res = await requeueBlockedTask(pipe, repo.dir, 'T-4', {
    state: 'done',
    deleteRemoteBranch: () => { called = true; },
  });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(called, false);
  const pending = readJson(path.join(pipe, 'queue', 'pending', 'T-4.json'));
  assert.deepStrictEqual(
    Object.keys(pending).sort(),
    ['createdAt', 'domain', 'history', 'id', 'promptContext', 'source', 'status', 'title'],
  );
  for (const key of ['headCommit', 'priorPartialDiff', 'keepRef', 'requeueReason']) {
    assert.strictEqual(key in pending, false, key);
  }
  assert.strictEqual(git(repo.dir, 'for-each-ref', 'refs/keep'), '');
});
