'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes

// Tests for src/requeue-keep.js: captureBranchState and writeKeepRef.
// The read-back and match failure paths are not reachable with real git in a temp repo,
// so they are covered by code review in this step, not by these tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const { captureBranchState, writeKeepRef } = require('../src/requeue-keep.js');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function createTestRepo() {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'requeue-keep-test-'));
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@test.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Test Repo\n');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'initial commit']);
  return repoDir;
}

// Creates `branch` with one commit beyond the current HEAD (the base).
function makeBranchWithOneCommit(repoDir, branch) {
  const base = git(repoDir, ['rev-parse', 'HEAD']);
  git(repoDir, ['checkout', '-b', branch]);
  fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'feature work\n');
  git(repoDir, ['add', 'feature.txt']);
  git(repoDir, ['commit', '-m', 'add feature']);
  return { base, branchHead: git(repoDir, ['rev-parse', 'HEAD']) };
}

function withRepo(fn) {
  const repoDir = createTestRepo();
  try {
    fn(repoDir);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

test('captureBranchState returns the branch head and a diff containing the added file', () => {
  withRepo((repoDir) => {
    const { base, branchHead } = makeBranchWithOneCommit(repoDir, 'feature-a');
    const state = captureBranchState(repoDir, 'feature-a', base);
    assert.equal(state.headCommit, branchHead);
    assert.match(state.diff, /feature\.txt/);
    assert.match(state.diff, /\+feature work/);
  });
});

test('captureBranchState throws for an unknown branch', () => {
  withRepo((repoDir) => {
    const base = git(repoDir, ['rev-parse', 'HEAD']);
    assert.throws(() => captureBranchState(repoDir, 'no-such-branch', base));
  });
});

test('writeKeepRef creates refs/keep/<n> that resolves to the given commit', () => {
  withRepo((repoDir) => {
    const { branchHead } = makeBranchWithOneCommit(repoDir, 'feature-b');
    const ref = writeKeepRef(repoDir, 42, branchHead);
    assert.equal(ref, 'refs/keep/42');
    assert.equal(git(repoDir, ['rev-parse', 'refs/keep/42']), branchHead);
  });
});

test('writeKeepRef throws with step "write" for a nonexistent commit and creates no ref', () => {
  withRepo((repoDir) => {
    const missing = '0123456789abcdef0123456789abcdef01234567';
    let caught = null;
    try {
      writeKeepRef(repoDir, 7, missing);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'expected writeKeepRef to throw');
    assert.equal(caught.step, 'write');
    assert.equal(git(repoDir, ['for-each-ref', 'refs/keep']), '');
  });
});
