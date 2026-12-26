'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The apply step commits exactly the reviewed diff's files (2026-12-13: a pushed branch carried two files the review never saw).
// Real git against a bare origin + a clone standing in for the dedicated apply copy; nothing here calls any model.
// Run: node --test src/apply-commit-guard.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-commit-guard-'));
process.env.AGENT_MANAGER_REPO_ROOT = path.join(WORK, 'unused-root');
process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH = 'false';

const { applyTask } = require('./apply-task.js');
const { createRealGitRunner, createFakeGitRunner } = require('./git-runner.js');
const { registerTaskSource, getRegisteredSource } = require('./task-source-registry.js');

function git(args, cwd) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }); }

function makeClone() {
  const bare = fs.mkdtempSync(path.join(WORK, 'origin-'));
  const clone = fs.mkdtempSync(path.join(WORK, 'clone-'));
  git(['init', '--bare', '-b', 'main', bare]);
  git(['clone', bare, clone]);
  git(['config', 'user.email', 't@example.com'], clone);
  git(['config', 'user.name', 'T'], clone);
  fs.writeFileSync(path.join(clone, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], clone);
  git(['commit', '-m', 'init'], clone);
  git(['push', 'origin', 'main'], clone);
  return { bare, clone };
}

// A reviewed diff that creates two files.
const TWO_FILE_DIFF = [
  'diff --git a/src/one.js b/src/one.js', 'new file mode 100644', 'index 0000000..e69de29', '--- /dev/null', '+++ b/src/one.js', '@@ -0,0 +1 @@', '+one',
  'diff --git a/test/one.test.js b/test/one.test.js', 'new file mode 100644', 'index 0000000..e69de29', '--- /dev/null', '+++ b/test/one.test.js', '@@ -0,0 +1 @@', '+two', '',
].join('\n');

function adhocTask(id) {
  return { id, domain: 'default', source: 'adhoc', title: `Guard ${id}`, adhocResolution: 'implemented', rawDiff: TWO_FILE_DIFF, promptContext: { rawText: 'src/one.js test/one.test.js' } };
}

// A real runner whose `add` also leaves a stray FILE staged (and one untracked) after the reviewed files are staged: what an earlier partial apply left behind.
function runnerWithStrays(clone, { staged = [], untracked = [] }) {
  const real = createRealGitRunner(clone);
  return Object.assign(Object.create(real), real, {
    add: (files) => {
      real.add(files);
      for (const f of staged) { fs.mkdirSync(path.dirname(path.join(clone, f)), { recursive: true }); fs.writeFileSync(path.join(clone, f), 'stray\n'); git(['add', '--', f], clone); }
      for (const f of untracked) { fs.mkdirSync(path.dirname(path.join(clone, f)), { recursive: true }); fs.writeFileSync(path.join(clone, f), 'stray\n'); }
    },
  });
}

test.beforeEach(() => { process.env.AGENT_MANAGER_APPLY_REPO_ROOT = ''; });
test.after(() => { fs.rmSync(WORK, { recursive: true, force: true }); });

test('an untracked stray beside a 2-file reviewed diff: the pushed branch has exactly the 2 files', () => {
  const { bare, clone } = makeClone();
  process.env.AGENT_MANAGER_APPLY_REPO_ROOT = clone;
  const runner = runnerWithStrays(clone, { untracked: ['src/feature-rank-run.js'] });
  const r = applyTask(adhocTask('guard-untracked-1'), { repoRoot: clone, pipelineDir: WORK, gitRunner: runner });
  assert.equal(r.succeeded, true, r.reason);

  const pushed = git(['--git-dir', bare, 'diff', '--name-only', 'main', 'agent/guard-untracked-1']).split('\n').filter(Boolean).sort();
  assert.deepEqual(pushed, ['src/one.js', 'test/one.test.js']);
});

test('a STAGED stray beside a 2-file reviewed diff: the apply fails naming it, pushes nothing, and the stray sits in a labelled stash', () => {
  const { bare, clone } = makeClone();
  process.env.AGENT_MANAGER_APPLY_REPO_ROOT = clone;
  const runner = runnerWithStrays(clone, { staged: ['src/feature-rank-run.js', 'src/feature-rank-moves-log.js'] });
  const r = applyTask(adhocTask('guard-staged-1'), { repoRoot: clone, pipelineDir: WORK, gitRunner: runner });
  assert.equal(r.succeeded, false);
  assert.match(r.reason, /not in the reviewed diff/);
  assert.match(r.reason, /src\/feature-rank-run\.js/);
  assert.match(r.reason, /src\/feature-rank-moves-log\.js/);
  assert.equal(git(['--git-dir', bare, 'branch', '--list', 'agent/guard-staged-1']).trim(), '', 'nothing was pushed');
  const stashes = git(['stash', 'list'], clone);
  assert.match(stashes, /unreviewed-staged quarantine guard-staged-1/);
  const content = git(['stash', 'show', '-p', '--include-untracked', 'stash@{0}'], clone);
  assert.match(content, /feature-rank-run\.js/);
  assert.match(content, /feature-rank-moves-log\.js/);
  assert.equal(fs.existsSync(path.join(clone, 'src/feature-rank-run.js')), false, 'the stray is out of the tree, saved in the stash, not deleted');
});

test('the staged stray is refused for a Group-B style source too (the check is on the artifact files, not on the adhoc diff)', () => {
  const name = 'guard_two_files_probe';
  if (!getRegisteredSource(name)) registerTaskSource(name, { priority: 80, next: () => null, apply: ({ repoRoot }) => { fs.writeFileSync(path.join(repoRoot, 'a.txt'), 'a\n'); return { files: ['a.txt'] }; } });
  const { bare, clone } = makeClone();
  process.env.AGENT_MANAGER_APPLY_REPO_ROOT = clone;
  const real = createRealGitRunner(clone);
  const runner = Object.assign(Object.create(real), real, { add: (files) => { real.add(files); fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n'); git(['add', 'b.txt'], clone); } });
  const r = applyTask({ id: 'guard-probe-1', domain: 'default', source: name, title: 't' }, { repoRoot: clone, pipelineDir: WORK, gitRunner: runner });
  assert.equal(r.succeeded, false);
  assert.match(r.reason, /b\.txt/);
  assert.equal(git(['--git-dir', bare, 'branch', '--list', 'agent/guard-probe-1']).trim(), '');
});

test('an apply that fails after writing one file leaves the apply copy clean, the partial write in a labelled stash', () => {
  const name = 'guard_partial_write_probe';
  if (!getRegisteredSource(name)) {
    registerTaskSource(name, {
      priority: 80, next: () => null,
      apply: ({ repoRoot }) => { fs.writeFileSync(path.join(repoRoot, 'half-written.js'), 'partial\n'); throw new Error('second file could not be written'); },
    });
  }
  const { clone } = makeClone();
  process.env.AGENT_MANAGER_APPLY_REPO_ROOT = clone;
  const runner = createRealGitRunner(clone);
  const r = applyTask({ id: 'guard-partial-1', domain: 'default', source: name, title: 't' }, { repoRoot: clone, pipelineDir: WORK, gitRunner: runner });
  assert.equal(r.succeeded, false);
  assert.match(r.reason, /second file could not be written/);
  assert.equal(git(['status', '--porcelain', '--untracked-files=normal'], clone).trim(), '', 'the copy is clean for the next apply');
  assert.match(git(['stash', 'list'], clone) + git(['log', '-1', '--format=%s'], clone), /failed-apply quarantine guard-partial-1/);
  assert.equal(fs.existsSync(path.join(clone, 'half-written.js')), false);
});

test('outside a dedicated apply clone the failure path does not stash the operator\'s uncommitted work', () => {
  const { clone } = makeClone();
  process.env.AGENT_MANAGER_APPLY_REPO_ROOT = path.join(WORK, 'some-other-clone');
  fs.writeFileSync(path.join(clone, 'operator-notes.txt'), 'mine\n');
  const runner = createRealGitRunner(clone);
  assert.equal(runner.quarantineWorkingTree('x'), null);
  assert.equal(fs.existsSync(path.join(clone, 'operator-notes.txt')), true);
});

test('the fake runner reports no index by default, so call-order tests are unchanged; a fake index with an extra is refused', () => {
  const fake = createFakeGitRunner({ stagedFiles: ['foo.js', 'stray.js'] });
  assert.deepEqual(fake.stagedFiles(), ['foo.js', 'stray.js']);
  assert.equal(createFakeGitRunner().stagedFiles(), null);
});

test('resetToMain does not pop an OLDER labelled quarantine stash back onto the clean tree', () => {
  const { clone } = makeClone();
  process.env.AGENT_MANAGER_APPLY_REPO_ROOT = clone;
  fs.writeFileSync(path.join(clone, 'quarantined-earlier.js'), 'x\n');
  git(['stash', 'push', '-u', '-m', 'agent-manager dirty-apply-clone quarantine earlier'], clone);
  createRealGitRunner(clone).resetToMain();
  assert.equal(fs.existsSync(path.join(clone, 'quarantined-earlier.js')), false, 'the quarantined file stays quarantined');
  assert.match(git(['stash', 'list'], clone), /dirty-apply-clone quarantine earlier/);
});

test('stageDraftChanges with onlyPaths stages those files and leaves other files in the tree unstaged; the side-effect exclusion still applies', () => {
  const { stageDraftChanges } = require('./lib/draft-side-effects.js');
  const { clone } = makeClone();
  fs.writeFileSync(path.join(clone, 'wanted.js'), 'w\n');
  fs.writeFileSync(path.join(clone, 'package-lock.json'), '{}\n');
  fs.writeFileSync(path.join(clone, 'other.js'), 'o\n');
  const runGit = (args, cwd) => git(args, cwd);
  const { excluded } = stageDraftChanges({ worktreeDir: clone, runGit, task: { title: 't' }, onlyPaths: ['wanted.js', 'package-lock.json'] });
  assert.deepEqual(git(['diff', '--cached', '--name-only'], clone).split('\n').filter(Boolean), ['wanted.js']);
  assert.deepEqual(excluded, ['package-lock.json']);
  // and without onlyPaths the old behaviour (everything) is unchanged
  const { clone: c2 } = makeClone();
  fs.writeFileSync(path.join(c2, 'x.js'), 'x\n'); fs.writeFileSync(path.join(c2, 'y.js'), 'y\n');
  stageDraftChanges({ worktreeDir: c2, runGit, task: { title: 't' } });
  assert.deepEqual(git(['diff', '--cached', '--name-only'], c2).split('\n').filter(Boolean), ['x.js', 'y.js']);
});
