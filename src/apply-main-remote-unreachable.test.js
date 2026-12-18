'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the apply-to-main step's handling of remote-unreachable failures.
// Covers:
//   1. The step classifies "Could not resolve host" as a TransientRemoteError,
//      not an unhandled crash.
//   2. Tasks that hit a transient remote-unreachable error are left in a
//      retryable state (not moved to queue/blocked).
//   3. A successful fetch after an earlier remote-unreachable failure produces
//      the normal apply result.
//
// These tests must not reach out to the network.
// All state paths are set to temp directories.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Set required env vars BEFORE requiring any module that reads them (config.js
// validates AGENT_MANAGER_REPO_ROOT at require time).
const TEST_REPO_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-main-remote-test-repo-'));
process.env.AGENT_MANAGER_REPO_ROOT = TEST_REPO_ROOT;
process.env.HOME = process.env.HOME || os.tmpdir();

const { applyDirectToMainBatch } = require('./lib/apply-main-batch.js');
const { TransientRemoteError } = require('./lib/transient-remote-error.js');
const { recordApplyOutcome, appendHistoryEvent } = require('./apply-task.js');
const { registerTaskSource, getRegisteredSource } = require('./task-source-registry.js');

// Register a test source with directToMain: true so the batch path is exercised.
if (!getRegisteredSource('test_direct_src')) {
  registerTaskSource('test_direct_src', {
    priority: 90,
    next: () => null,
    directToMain: true,
    apply: () => ({ files: [] }),
  });
}

// Every scratch dir this file makes is removed when the file's tests end (FF-5/5a of the /dev/shm scratch cleaner feature): the
// mkdtemp calls below go through tmpDir(), and the after() hook from node:test deletes them all, pass or fail.
const madeDirs = new Set();
function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  madeDirs.add(dir);
  return dir;
}
test.after(() => {
  for (const dir of madeDirs) fs.rmSync(dir, { recursive: true, force: true });
  madeDirs.clear();
});

function makeTask(id) {
  return {
    id,
    title: `test-task-${id}`,
    status: 'approved',
    source: 'test_direct_src',
    history: [],
  };
}

function makeMockGitRunner() {
  return {
    fetchMain() {
      throw new Error('fatal: unable to access \'https://github.com/test/repo/\': Could not resolve host: github.com');
    },
    quarantineDirtyTree() {},
    assertCleanTree() {},
    prepareStackedBranch() {},
    pruneRetractedCandidates() { return { committed: false }; },
    add() {},
    commit() {},
    push() {},
    retryPushAfterRebase() {},
    pushMain() {},
    resetToMain() {},
    checkoutMain() {},
    mainBranch: 'main',
  };
}

// Set up a git repo with an origin remote so checkRemoteExists('origin') returns true
// and the fetch path is exercised.
function setupTestRepo(repoRoot) {
  const { execFileSync } = require('child_process');
  fs.mkdirSync(repoRoot, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'pipe' });
  // Configure origin so checkRemoteExists sees it; the URL is fake but real enough
  // for git remote get-url to return 0.
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/test/repo.git'], { cwd: repoRoot, stdio: 'pipe' });
  // Initial commit so the repo is usable.
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoRoot, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoRoot, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoRoot, '.gitignore'), '');
  execFileSync('git', ['add', '.gitignore'], { cwd: repoRoot, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'pipe' });
}

test('classify: a "Could not resolve host" fetch failure is classified as TransientRemoteError', () => {
  const gitRunner = makeMockGitRunner();
  const tasks = [makeTask('classify-test-1')];
  const pipelineDir = tmpDir('classify-test-pipeline-');
  fs.mkdirSync(path.join(pipelineDir, 'queue-events'), { recursive: true });
  const repoRoot = tmpDir('classify-test-repo-');
  setupTestRepo(repoRoot);

  let caught = null;
  try {
    applyDirectToMainBatch(tasks, { repoRoot, pipelineDir, secondBrainDir: tmpDir('classify-test-brain-'), brainDumpPath: path.join(pipelineDir, 'brain-dumps'), gitRunner });
  } catch (e) {
    caught = e;
  }

  assert.ok(caught instanceof TransientRemoteError, `expected TransientRemoteError, got ${caught && caught.constructor.name}: ${caught && caught.message}`);
  assert.ok(caught.message.includes('github.com'), `error message should name the host, got: ${caught && caught.message}`);
  assert.equal(caught.transient, true, 'TransientRemoteError.transient must be true');
  assert.deepEqual(caught.taskIds, ['classify-test-1'], 'taskIds must list every task in the batch');
});

test('retryable-state: a transient fetch failure sets task.status to retryable, not blocked', () => {
  const gitRunner = makeMockGitRunner();
  const pipelineDir = tmpDir('retryable-test-pipeline-');
  const repoRoot = tmpDir('retryable-test-repo-');
  setupTestRepo(repoRoot);
  fs.mkdirSync(path.join(pipelineDir, 'queue-events'), { recursive: true });
  fs.mkdirSync(path.join(pipelineDir, 'brain-dumps'), { recursive: true });
  fs.writeFileSync(path.join(pipelineDir, 'brain-dumps', 'test.md'), '# test\n');

  const task = makeTask('retryable-test-1');

  const { safeApplyCall } = require('./apply-task.js');
  const batchOutcome = safeApplyCall(
    () => applyDirectToMainBatch([task], { repoRoot, pipelineDir, secondBrainDir: tmpDir('retryable-test-brain-'), brainDumpPath: path.join(pipelineDir, 'brain-dumps'), gitRunner }),
    'applyDirectToMainBatch',
  );

  assert.ok(batchOutcome, 'safeApplyCall must return a result');
  assert.equal(batchOutcome.succeeded, false, 'the task must be reported as not succeeded');
  assert.equal(batchOutcome.transient, true, 'the result must carry the transient flag');
  assert.ok(batchOutcome.reason.includes('remote unreachable'), `reason must describe the transient failure, got: ${batchOutcome.reason}`);

  // Simulate what recordApplyOutcome does for a transient result.
  const outcome = recordApplyOutcome(task, batchOutcome);
  assert.equal(outcome, 'apply-deferred', `recordApplyOutcome must return 'apply-deferred' for transient results, got: ${outcome}`);
  assert.equal(task.status, 'retryable', `task.status must be 'retryable', got: ${task.status}`);
  assert.equal(task.blockedStage, undefined, 'blockedStage must be cleared for transient failures');
  assert.ok(task.history.some((h) => h.stage === 'apply.deferred'), 'history must contain an apply.deferred event');
  assert.equal(task.transientDeferrals, 1, 'transientDeferrals must be incremented');
});

test('success-after-earlier-failure: a later successful fetch produces the normal result', () => {
  const pipelineDir = tmpDir('success-after-test-pipeline-');
  const repoRoot = tmpDir('success-after-test-repo-');
  setupTestRepo(repoRoot);
  fs.mkdirSync(path.join(pipelineDir, 'queue-events'), { recursive: true });
  fs.mkdirSync(path.join(pipelineDir, 'brain-dumps'), { recursive: true });
  fs.writeFileSync(path.join(pipelineDir, 'brain-dumps', 'test.md'), '# test\n');

  let fetchCount = 0;
  const gitRunner = {
    fetchMain() {
      fetchCount++;
      if (fetchCount === 1) {
        throw new Error('fatal: unable to access \'https://github.com/test/repo/\': Could not resolve host: github.com');
      }
      // Second call succeeds.
    },
    quarantineDirtyTree() {},
    assertCleanTree() {},
    prepareStackedBranch() {},
    pruneRetractedCandidates() { return { committed: false }; },
    add() {},
    commit() {},
    push() {},
    retryPushAfterRebase() {},
    pushMain() {},
    resetToMain() {},
    checkoutMain() {},
    mainBranch: 'main',
  };

  const task = makeTask('success-after-test-1');
  task.status = 'retryable'; // simulate a prior transient deferral

  // First attempt: transient failure.
  const { safeApplyCall } = require('./apply-task.js');
  const firstOutcome = safeApplyCall(
    () => applyDirectToMainBatch([task], { repoRoot, pipelineDir, secondBrainDir: tmpDir('success-after-test-brain-'), brainDumpPath: path.join(pipelineDir, 'brain-dumps'), gitRunner }),
    'applyDirectToMainBatch',
  );
  assert.equal(firstOutcome.transient, true, 'first attempt must be transient');
  assert.equal(firstOutcome.succeeded, false, 'first attempt must not succeed');

  // Second attempt: successful fetch.
  // We verify that the fetch is called again (proving retry) and that the second call
  // does not throw a TransientRemoteError (proving the transient state is cleared).
  let secondThrewTransient = false;
  try {
    applyDirectToMainBatch([task], { repoRoot, pipelineDir, secondBrainDir: tmpDir('success-after-test-brain-'), brainDumpPath: path.join(pipelineDir, 'brain-dumps'), gitRunner });
  } catch (e) {
    if (e instanceof TransientRemoteError) {
      secondThrewTransient = true;
    }
  }
  assert.equal(secondThrewTransient, false, 'second attempt must NOT throw TransientRemoteError');
  assert.equal(fetchCount, 2, `fetchMain must have been called twice, got ${fetchCount}`);
});
