'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Worktree cleanup in src/agentic-draft-common.js: cleanupAdhocWorktree and the finally in runAgenticDraftInWorktree.
// Real throwaway git repos in os.tmpdir(), removed after each test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { cleanupAdhocWorktree, runAgenticDraftInWorktree } = require('./agentic-draft-common.js');

const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
const quiet = () => {};

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function branchExists(repo, name) {
  return g(['branch', '--list', name], repo).trim() !== '';
}

// A plain repo with one commit on main.
function plainRepo(t) {
  const dir = tempDir(t, 'agentic-cleanup-repo-');
  g(['init', '-q', '-b', 'main'], dir);
  g(['config', 'user.email', 't@t'], dir);
  g(['config', 'user.name', 't'], dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  g(['add', '-A'], dir);
  g(['commit', '-qm', 'init'], dir);
  return dir;
}

// A bare origin and a clone with one commit pushed to origin/main, so prepareAdhocWorktree can fetch and branch from it.
function originAndClone(t) {
  const dir = tempDir(t, 'agentic-cleanup-origin-');
  const origin = path.join(dir, 'origin.git');
  const clone = path.join(dir, 'clone');
  g(['init', '-q', '--bare', '-b', 'main', origin], dir);
  g(['clone', '-q', origin, clone], dir);
  g(['config', 'user.email', 't@t'], clone);
  g(['config', 'user.name', 't'], clone);
  g(['checkout', '-q', '-b', 'main'], clone);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'original\n');
  g(['add', '-A'], clone);
  g(['commit', '-qm', 'init'], clone);
  g(['push', '-q', 'origin', 'main'], clone);
  return clone;
}

test('cleanupAdhocWorktree on a missing worktree does not throw and still deletes the branch', (t) => {
  const repo = plainRepo(t);
  g(['branch', 'throwaway/missing-wt'], repo);
  const origErr = console.error; console.error = quiet; t.after(() => { console.error = origErr; });
  const missing = path.join(tempDir(t, 'agentic-cleanup-gone-'), 'no-such-worktree');
  assert.doesNotThrow(() => cleanupAdhocWorktree(repo, missing, 'throwaway/missing-wt'));
  assert.equal(branchExists(repo, 'throwaway/missing-wt'), false, 'the branch is deleted even though the worktree was missing');
});

test('cleanupAdhocWorktree removes an existing worktree directory and its branch', (t) => {
  const repo = plainRepo(t);
  const wt = path.join(tempDir(t, 'agentic-cleanup-wt-'), 'wt');
  g(['worktree', 'add', '-q', '-b', 'throwaway/wt-live', wt, 'main'], repo);
  assert.ok(fs.existsSync(path.join(wt, 'a.txt')), 'the worktree was created');
  cleanupAdhocWorktree(repo, wt, 'throwaway/wt-live');
  assert.equal(fs.existsSync(wt), false, 'the worktree directory is removed');
  assert.equal(branchExists(repo, 'throwaway/wt-live'), false, 'the branch is deleted');
});

test('cleanupAdhocWorktree logs and does not throw when git refuses to delete the branch', (t) => {
  const repo = plainRepo(t);
  const logged = [];
  const origErr = console.error; console.error = (...a) => logged.push(a.join(' ')); t.after(() => { console.error = origErr; });
  const missing = path.join(tempDir(t, 'agentic-cleanup-gone-'), 'no-such-worktree');
  // main is checked out in the repo, so `git branch -D main` is refused.
  assert.doesNotThrow(() => cleanupAdhocWorktree(repo, missing, 'main'));
  assert.ok(logged.some((l) => /git branch -D main/.test(l)), `the refusal is logged: ${logged.join(' | ')}`);
  assert.equal(branchExists(repo, 'main'), true, 'main is untouched');
});

test('runAgenticDraftInWorktree removes the worktree after a normal pass', async (t) => {
  const clone = originAndClone(t);
  let wt = null;
  const out = await runAgenticDraftInWorktree({ id: 'cleanup-normal-test', history: [] }, {
    repoRoot: clone,
    modelLabel: 'test-model',
    runInWorktree: async (dir) => {
      wt = dir;
      assert.ok(fs.existsSync(dir), 'the worktree exists while the draft runs');
      return { response: 'RESOLUTION: implemented\nnothing to do', degenerate: false };
    },
  });
  assert.ok(wt, 'runInWorktree was reached');
  assert.notEqual(out.succeeded, false, `unexpected setup failure: ${out.reason}`);
  assert.equal(fs.existsSync(wt), false, 'the worktree directory is removed after the pass');
});

test('runAgenticDraftInWorktree removes the worktree and rethrows the error when the draft throws', async (t) => {
  const clone = originAndClone(t);
  let wt = null;
  await assert.rejects(runAgenticDraftInWorktree({ id: 'cleanup-throw-test', history: [] }, {
    repoRoot: clone,
    modelLabel: 'test-model',
    runInWorktree: async (dir) => {
      wt = dir;
      assert.ok(fs.existsSync(dir), 'the worktree exists while the draft runs');
      throw new Error('draft exploded');
    },
  }), /draft exploded/);
  assert.ok(wt, 'runInWorktree was reached');
  assert.equal(fs.existsSync(wt), false, 'the worktree directory is removed even though the draft threw');
});
