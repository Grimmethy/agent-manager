'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { sweepBranchConflicts, SETTLE_MS, STATE_FILE } = require('./branch-conflict-readmit-sweep.js');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
// Same contract as the sweep's defaultGit (not exported), so the hooks below can wrap it.
const realGit = (cwd, args) => {
  try { return { code: 0, out: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }) }; }
  catch (e) { return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || '') }; }
};

function makeWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conflict-readmit-mem-'));
  const bare = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  git(root, 'init', '--bare', '-b', 'main', bare);
  git(root, 'clone', '-q', bare, repo);
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'init'); git(repo, 'push', '-q', 'origin', 'main');
  const pipelineDir = path.join(root, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'done'), { recursive: true });
  const commitOnBranch = (branch, file, content) => {
    git(repo, 'checkout', '-q', '-B', branch, 'origin/main');
    fs.writeFileSync(path.join(repo, file), content);
    git(repo, 'commit', '-q', '-am', `change ${file}`); git(repo, 'push', '-q', '-f', 'origin', branch);
    git(repo, 'checkout', '-q', 'main');
  };
  const commitOnMain = (file, content) => {
    git(repo, 'checkout', '-q', 'main'); git(repo, 'pull', '-q', '--ff-only', 'origin', 'main');
    fs.writeFileSync(path.join(repo, file), content);
    git(repo, 'commit', '-q', '-am', `main ${file}`); git(repo, 'push', '-q', 'origin', 'main');
  };
  return { root, repo, pipelineDir, commitOnBranch, commitOnMain };
}

function putTask(pipelineDir, id, branch, extra = {}) {
  const task = {
    id, domain: 'adhoc', source: 'derived_task', status: 'done', terminalDisposition: 'pending-merge',
    promptContext: { rawText: 'fix it' },
    history: [{ stage: 'applied', at: 'x', detail: branch }], ...extra,
  };
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'done', `${id}.json`), JSON.stringify(task, null, 2));
  return task;
}
const taskFile = (w, id) => path.join(w.pipelineDir, 'queue', 'done', `${id}.json`);
const readTask = (w, id) => JSON.parse(fs.readFileSync(taskFile(w, id), 'utf8'));

const run = (w, now, extra = {}) => sweepBranchConflicts({
  pipelineDir: w.pipelineDir, repoRoot: w.repo, mainBranch: 'main', now, modeOverride: 'on', git: realGit, ...extra,
});

// agent/t1 changes a.txt; main then changes the same line, so the branch conflicts with main.
function conflictWorld(extra = {}) {
  const w = makeWorld();
  w.commitOnBranch('agent/t1', 'a.txt', 'one\nTWO-branch\nthree\n');
  putTask(w.pipelineDir, 't1', 'agent/t1', extra);
  w.commitOnMain('a.txt', 'one\nTWO-main\nthree\n');
  return w;
}

test('a record removed between the pre-pass and the requeue is skipped, not written back, and reported with its reason', async () => {
  const w = conflictWorld();
  let calls = 0;
  const requeue = async () => { calls += 1; return { ok: true }; };
  const t0 = Date.now();
  await run(w, t0, { requeue });                              // first sighting
  // Second run: the record is deleted while the conflict check runs, i.e. after the pre-pass read it.
  const gitDeleting = (cwd, args) => { if (args[0] === 'merge-tree') fs.rmSync(taskFile(w, 't1'), { force: true }); return realGit(cwd, args); };
  const s = await run(w, t0 + SETTLE_MS + 1000, { git: gitDeleting, requeue });
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(taskFile(w, 't1')), false);      // not recreated
  assert.deepEqual(s.skipped, [{ id: 't1', branch: 'agent/t1', reason: 'gone' }]);
  assert.equal(s.errors, 0);
});

test('a record changed between the pre-pass and the requeue is skipped and its new content is not overwritten', async () => {
  const w = conflictWorld();
  let calls = 0;
  const requeue = async () => { calls += 1; return { ok: true }; };
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const gitChanging = (cwd, args) => {
    if (args[0] === 'merge-tree') {
      const t = readTask(w, 't1');
      t.history = [{ stage: 'applied', at: 'y', detail: 'agent/other' }];
      fs.writeFileSync(taskFile(w, 't1'), JSON.stringify(t, null, 2));
    }
    return realGit(cwd, args);
  };
  const s = await run(w, t0 + SETTLE_MS + 1000, { git: gitChanging, requeue });
  assert.equal(calls, 0);
  assert.deepEqual(s.skipped, [{ id: 't1', branch: 'agent/t1', reason: 'branch-changed' }]);
  const onDisk = readTask(w, 't1');
  assert.equal(onDisk.history.length, 1);                      // the sweep's history entry was not written
  assert.equal(onDisk.history[0].detail, 'agent/other');
  assert.equal(onDisk.promptContext.priorVerdict, undefined);
});

test('a humanQueued task with a conflicting branch is requeued when the caller passes allowHumanPrioritised: true', async () => {
  const w = conflictWorld({ humanQueued: true });
  let calls = 0;
  const requeue = async () => { calls += 1; return { ok: true }; };
  const t0 = Date.now();
  await run(w, t0, { requeue, allowHumanPrioritised: true });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue, allowHumanPrioritised: true });
  assert.equal(s.requeued.length, 1);
  assert.equal(calls, 1);
  assert.deepEqual(s.skipped, []);
  assert.equal(readTask(w, 't1').promptContext.priorVerdict.kind, 'main-moved');
});

test('without allowHumanPrioritised a humanQueued task with a conflicting branch is left alone', async () => {
  const w = conflictWorld({ humanQueued: true });
  let calls = 0;
  const requeue = async () => { calls += 1; return { ok: true }; };
  const t0 = Date.now();
  await run(w, t0, { requeue });
  const s = await run(w, t0 + SETTLE_MS + 1000, { requeue });
  assert.equal(calls, 0);
  assert.equal(s.observed.length, 0);
  assert.equal(s.requeued.length, 0);
});
