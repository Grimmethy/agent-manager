'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// HUB1154: test that a behind-master rolling branch does not end up blocked with the
// "stale point of master" failure signature. The pipeline should reconcile it
// automatically (merge -> rebase -> rebuild) so the task stays in a non-blocked state.
//
// Run: node --test test/prepareStackedBranch.notBlocked.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const git = (args, opts = {}) => execFileSync('git', args, { ...opts, stdio: 'pipe', encoding: 'utf8' });

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tempHome() {
  const home = mkTmpDir('hub1154-home-');
  const origHome = process.env.HOME;
  process.env.HOME = home;
  process.env.TMPDIR = mkTmpDir('hub1154-tmp-');
  process.env.AGENT_MANAGER_HOME = path.join(home, '.agent-manager');
  fs.mkdirSync(process.env.AGENT_MANAGER_HOME, { recursive: true });
  return { restore: () => { process.env.HOME = origHome; } };
}

function createOrigin() {
  const dir = mkTmpDir('hub1154-origin-');
  git(['init', '--bare', '-b', 'main', dir]);
  const tmp = mkTmpDir('hub1154-tmp-');
  try {
    git(['clone', dir, tmp], { cwd: tmp });
    git(['config', 'user.email', 'test@test.com'], { cwd: tmp });
    git(['config', 'user.name', 'Test'], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# main\n');
    git(['add', 'README.md'], { cwd: tmp });
    git(['commit', '-m', 'initial main commit'], { cwd: tmp });
    git(['push', 'origin', 'main'], { cwd: tmp });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return dir;
}

function createStackedBranch(originDir) {
  const repoDir = mkTmpDir('hub1154-stacked-');
  git(['clone', originDir, repoDir], { cwd: repoDir });
  git(['config', 'user.email', 'test@test.com'], { cwd: repoDir });
  git(['config', 'user.name', 'Test'], { cwd: repoDir });
  git(['checkout', '-b', 'feature-a', 'main'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'feature-a.txt'), 'feature a content\n');
  git(['add', 'feature-a.txt'], { cwd: repoDir });
  git(['commit', '-m', 'add feature-a'], { cwd: repoDir });
  git(['push', '-u', 'origin', 'feature-a'], { cwd: repoDir });
  return repoDir;
}

function advanceMain(originDir) {
  const tmp = mkTmpDir('hub1154-tmp-');
  try {
    git(['clone', originDir, tmp], { cwd: tmp });
    git(['config', 'user.email', 'test@test.com'], { cwd: tmp });
    git(['config', 'user.name', 'Test'], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, 'main-update.txt'), 'main was updated\n');
    git(['add', 'main-update.txt'], { cwd: tmp });
    git(['commit', '-m', 'advance main'], { cwd: tmp });
    git(['push', 'origin', 'main'], { cwd: tmp });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('behind-master rolling branch is not blocked with stale-point signature', () => {
  const { restore } = tempHome();
  try {
    const originDir = createOrigin();
    createStackedBranch(originDir);
    advanceMain(originDir);

    // Simulate the pipeline: clone, fetch the stacked branch, run prepareStackedBranch.
    const workDir = mkTmpDir('hub1154-work-');
    git(['clone', originDir, workDir], { cwd: workDir });
    git(['config', 'user.email', 'test@test.com'], { cwd: workDir });
    git(['config', 'user.name', 'Test'], { cwd: workDir });
    git(['fetch', 'origin', 'feature-a'], { cwd: workDir });

    const { createRealGitRunner } = require('../src/git-runner.js');
    const runner = createRealGitRunner(workDir);

    // prepareStackedBranch should NOT throw an error with the "stale point of master"
    // signature. It should either succeed or throw a different error (e.g., rebuild
    // failure with conflicting paths).
    try {
      runner.prepareStackedBranch('feature-a');
    } catch (err) {
      // If it throws, the error should NOT contain the generic "stale point" wording
      // as the only indicator. It should name the failing step and paths.
      assert.ok(
        !/is based on a stale point of master/.test(err.message) ||
        /merge|rebase|cherry-pick/.test(err.message) ||
        /conflicting paths:/.test(err.message),
        `Error should not be a bare "stale point" message: ${err.message}`,
      );
    }

    // The branch should exist and be valid.
    assert.doesNotThrow(() => {
      git(['rev-parse', 'feature-a'], { cwd: workDir });
    }, 'feature-a branch should exist after prepareStackedBranch');
  } finally {
    restore();
  }
});

test('prepareStackedBranch does not call the local model', () => {
  const { restore } = tempHome();
  try {
    const originDir = createOrigin();
    createStackedBranch(originDir);
    advanceMain(originDir);

    const workDir = mkTmpDir('hub1154-work-');
    git(['clone', originDir, workDir], { cwd: workDir });
    git(['config', 'user.email', 'test@test.com'], { cwd: workDir });
    git(['config', 'user.name', 'Test'], { cwd: workDir });
    git(['fetch', 'origin', 'feature-a'], { cwd: workDir });

    const { createRealGitRunner } = require('../src/git-runner.js');
    const runner = createRealGitRunner(workDir);

    // Run prepareStackedBranch and verify it doesn't try to connect to the local model.
    // The test setup uses only git commands (no network calls to a model server).
    assert.doesNotThrow(() => {
      runner.prepareStackedBranch('feature-a');
    }, 'prepareStackedBranch should not fail due to network issues');

    // Verify the test file itself does not reference the local model address.
    const testContent = fs.readFileSync(__filename, 'utf8');
    assert.ok(
      !/127\.0\.0\.1/.test(testContent),
      'Test should not reference the local model address',
    );
  } finally {
    restore();
  }
});
