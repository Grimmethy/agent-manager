'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRealGitRunner, DIRTY_CLONE_ERROR_PREFIX } = require('../src/git-runner.js');
const { isCandidateCommitPath } = require('../src/lib/apply-clone-dirt.js');

const LABEL = 'Triage batch: generated candidate docs (auto)';

function git(cwd, args) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-gen-'));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'test']);
  fs.mkdirSync(path.join(dir, 'Docs'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'Docs', 'X_CANDIDATES.md'), 'v1\n');
  fs.writeFileSync(path.join(dir, 'src', 'unknown.js'), 'a\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

test('generated-only dirt is committed under the label and apply continues', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'Docs', 'X_CANDIDATES.md'), 'v2\n');
  const runner = createRealGitRunner(dir);
  assert.doesNotThrow(() => runner.assertCleanTree());
  assert.equal(git(dir, ['log', '-1', '--format=%s']).trim(), LABEL);
  assert.equal(git(dir, ['show', 'HEAD:Docs/X_CANDIDATES.md']), 'v2\n');
  assert.equal(git(dir, ['status', '--porcelain', '--untracked-files=no']).trim(), '');
  assert.equal(git(dir, ['stash', 'list']).trim(), '');
});

test('mixed dirt stops apply, commits nothing, stashes nothing, leaves unknown file untouched', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'Docs', 'X_CANDIDATES.md'), 'v2\n');
  fs.writeFileSync(path.join(dir, 'src', 'unknown.js'), 'b\n');
  const runner = createRealGitRunner(dir);
  assert.throws(
    () => runner.assertCleanTree(),
    (err) => String(err.message).startsWith(DIRTY_CLONE_ERROR_PREFIX),
  );
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'unknown.js'), 'utf8'), 'b\n');
  assert.equal(git(dir, ['stash', 'list']).trim(), '');
  assert.equal(git(dir, ['log', '-1', '--format=%s']).trim(), 'init');
  assert.equal(git(dir, ['show', 'HEAD:Docs/X_CANDIDATES.md']), 'v1\n');
});

test('unknown-only dirt stops apply and its bytes are unchanged', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'src', 'unknown.js'), 'b\n');
  const runner = createRealGitRunner(dir);
  assert.throws(
    () => runner.assertCleanTree(),
    (err) => String(err.message).startsWith(DIRTY_CLONE_ERROR_PREFIX),
  );
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'unknown.js'), 'utf8'), 'b\n');
  assert.equal(git(dir, ['stash', 'list']).trim(), '');
  assert.equal(git(dir, ['log', '-1', '--format=%s']).trim(), 'init');
});

test('isCandidateCommitPath: generated paths match, others do not', () => {
  for (const p of ['Docs/a_CANDIDATES.md', 'task-logs/x.log', 'queue/q.json']) {
    assert.equal(isCandidateCommitPath(p), true, p);
  }
  for (const p of ['Docs/sub/a_CANDIDATES.md', 'Docs/notes.md', '../queue/x', 'src/queue/x']) {
    assert.equal(isCandidateCommitPath(p), false, p);
  }
});
