'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createRealGitRunner } = require('./git-runner.js');
const { keptCommitShas } = require('./lib/rebuildStaleStackedBranch.js');

// Helper: run git in a directory, returning stdout.
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Helper: create a bare origin repo and a working clone.
function makeRepo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stacked-rebuild-test-'));
  const bareDir = path.join(tmpDir, 'origin.git');
  const repoDir = path.join(tmpDir, 'work');

  // Create bare origin.
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });

  // Clone it.
  execFileSync('git', ['clone', bareDir, repoDir], { stdio: 'ignore' });
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);

  // Detect the default branch name (main or master).
  const defaultBranch = git(['symbolic-ref', '--short', 'HEAD'], repoDir).trim();

  return { tmpDir, bareDir, repoDir, defaultBranch };
}

// Helper: commit a file in a repo.
function commitFile(repoDir, file, content, msg) {
  fs.writeFileSync(path.join(repoDir, file), content);
  git(['add', file], repoDir);
  git(['commit', '-m', msg], repoDir);
}

test('keptCommitShas: returns only the + lines in order', () => {
  const input = `+ abc123 commit one
-def456 already applied
+ ghi789 commit two

+ jkl012 commit three`;
  const result = keptCommitShas(input);
  assert.deepEqual(result, ['abc123', 'ghi789', 'jkl012']);
});

test('keptCommitShas: handles empty input', () => {
  assert.deepEqual(keptCommitShas(''), []);
  assert.deepEqual(keptCommitShas(null), []);
  assert.deepEqual(keptCommitShas(undefined), []);
});

test('keptCommitShas: ignores ? lines', () => {
  const input = `? mno345 unknown
+ pqr678 kept`;
  const result = keptCommitShas(input);
  assert.deepEqual(result, ['pqr678']);
});

test('rebuildStaleStackedBranch: publish uses --force-with-lease, never plain --force', () => {
  const src = fs.readFileSync(path.join(__dirname, 'lib', 'rebuildStaleStackedBranch.js'), 'utf8');
  assert.ok(src.includes('--force-with-lease='), 'the rebuild module uses --force-with-lease=');
  // Strip comments and template literals to avoid false positives from docs.
  const code = src.replace(/\/\/.*$/gm, '').replace(/`[^`]*`/g, '');
  assert.ok(!/--force\b/.test(code), 'the rebuild module does not use plain --force for push');
});

test('rebuildStaleStackedBranch: rescue branch is created when both sync paths fail', () => {
  const { repoDir, bareDir, defaultBranch } = makeRepo();
  commitFile(repoDir, 'shared.txt', 'line1\nline2\nline3\n', 'main base');
  git(['push', 'origin', defaultBranch], repoDir);
  git(['checkout', '-b', 'agent/test'], repoDir);
  fs.appendFileSync(path.join(repoDir, 'shared.txt'), 'rolling line\n');
  git(['add', 'shared.txt'], repoDir);
  git(['commit', '-m', 'rolling edit'], repoDir);
  git(['push', '-u', 'origin', 'agent/test'], repoDir);
  git(['checkout', defaultBranch], repoDir);
  fs.appendFileSync(path.join(repoDir, 'shared.txt'), 'main line\n');
  git(['add', 'shared.txt'], repoDir);
  git(['commit', '-m', 'main moves'], repoDir);
  git(['push', 'origin', defaultBranch], repoDir);
  const runner = createRealGitRunner(repoDir);
  const origError = console.error;
  console.error = () => {};
  try {
    runner.prepareStackedBranch('agent/test');
    assert.fail('should have thrown');
  } catch { /* expected */ } finally { console.error = origError; }
  const rescued = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent/test-rescued-*'], repoDir).trim().split('\n').filter(Boolean);
  assert.ok(rescued.length >= 1, 'a rescue branch was created');
});

test('rebuildStaleStackedBranch: merge and rebase both fail, throws with conflicting paths', () => {
  const { repoDir, bareDir, defaultBranch } = makeRepo();

  // Set up: create initial commit on main, push it.
  commitFile(repoDir, 'shared.txt', 'line1\nline2\nline3\n', 'main base');
  git(['push', 'origin', defaultBranch], repoDir);

  // Create a rolling branch and modify the shared file.
  git(['checkout', '-b', 'agent/test'], repoDir);
  fs.appendFileSync(path.join(repoDir, 'shared.txt'), 'rolling line\n');
  git(['add', 'shared.txt'], repoDir);
  git(['commit', '-m', 'rolling edit'], repoDir);
  git(['push', '-u', 'origin', 'agent/test'], repoDir);

  // Move main forward with a CONFLICTING change on the same file.
  git(['checkout', defaultBranch], repoDir);
  fs.appendFileSync(path.join(repoDir, 'shared.txt'), 'main line\n');
  git(['add', 'shared.txt'], repoDir);
  git(['commit', '-m', 'main moves'], repoDir);
  git(['push', 'origin', defaultBranch], repoDir);

  // Now main has moved, and the rolling branch is based on an older point.
  // Both merge and rebase will conflict on shared.txt.
  const runner = createRealGitRunner(repoDir);

  // Capture console.error to suppress noise.
  const origError = console.error;
  console.error = () => {};

  try {
    runner.prepareStackedBranch('agent/test');
    assert.fail('should have thrown');
  } catch (err) {
    assert.match(err.message, /conflicting paths:/, 'error should contain conflicting paths');
  } finally {
    console.error = origError;
  }
});

test('rebuildStaleStackedBranch: commits already in main are dropped', () => {
  const { repoDir, bareDir, defaultBranch } = makeRepo();

  // Set up: create initial commit on main, push it.
  commitFile(repoDir, 'base.txt', 'base\n', 'base');
  git(['push', 'origin', defaultBranch], repoDir);

  // Create a rolling branch with two commits.
  git(['checkout', '-b', 'agent/test'], repoDir);
  commitFile(repoDir, 'commit1.txt', 'commit1\n', 'commit 1');
  commitFile(repoDir, 'commit2.txt', 'commit2\n', 'commit 2');
  git(['push', '-u', 'origin', 'agent/test'], repoDir);

  // Move main forward with the SAME changes (same patch, different SHA).
  git(['checkout', defaultBranch], repoDir);
  commitFile(repoDir, 'commit1.txt', 'commit1\n', 'main: commit1');
  commitFile(repoDir, 'commit2.txt', 'commit2\n', 'main: commit2');
  git(['push', 'origin', defaultBranch], repoDir);

  // Now the rolling branch has commits that are already in main (patch-equivalent).
  const runner = createRealGitRunner(repoDir);

  // Capture console.error to suppress noise.
  const origError = console.error;
  console.error = () => {};

  try {
    runner.prepareStackedBranch('agent/test');
    // Should not throw.
  } catch (err) {
    assert.fail(`should not have thrown: ${err.message}`);
  } finally {
    console.error = origError;
  }

  // Verify the branch is based on current main.
  const localTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  const mainTip = git(['rev-parse', `origin/${defaultBranch}`], repoDir).trim();
  assert.ok(
    git(['merge-base', '--is-ancestor', mainTip, localTip], repoDir).trim() === '',
    'main should be an ancestor of the rebuilt branch',
  );
});

test('rebuildStaleStackedBranch: non-stale rebase success path unchanged', () => {
  // This test verifies that the non-stale paths (fast-forward, merge success, rebase success)
  // are not affected by the rebuild logic.
  const { repoDir, bareDir, defaultBranch } = makeRepo();

  // Set up: create initial commit on main, push it.
  commitFile(repoDir, 'main.txt', 'main content\n', 'main base');
  git(['push', 'origin', defaultBranch], repoDir);

  // Create a rolling branch with a commit.
  git(['checkout', '-b', 'agent/test'], repoDir);
  commitFile(repoDir, 'rolling.txt', 'rolling content\n', 'rolling commit');
  git(['push', '-u', 'origin', 'agent/test'], repoDir);

  // Move main forward with a NON-conflicting change.
  git(['checkout', defaultBranch], repoDir);
  commitFile(repoDir, 'unrelated.txt', 'unrelated\n', 'main moves');
  git(['push', 'origin', defaultBranch], repoDir);

  // Now main has moved, but the rolling branch can be rebased cleanly.
  const runner = createRealGitRunner(repoDir);

  // Capture console.error to suppress noise.
  const origError = console.error;
  console.error = () => {};

  try {
    runner.prepareStackedBranch('agent/test');
    // Should not throw.
  } catch (err) {
    assert.fail(`should not have thrown: ${err.message}`);
  } finally {
    console.error = origError;
  }

  // Verify the branch is based on current main.
  const localTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  const mainTip = git(['rev-parse', `origin/${defaultBranch}`], repoDir).trim();
  assert.ok(
    git(['merge-base', '--is-ancestor', mainTip, localTip], repoDir).trim() === '',
    'main should be an ancestor of the rebuilt branch',
  );
});
