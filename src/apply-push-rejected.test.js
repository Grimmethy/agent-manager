'use strict';

// A push the remote rejects as non-fast-forward can never succeed again: apply must not keep pushing it on every pass. It holds the record for a person with the reason;
// a network or server failure still keeps the branch and retries (src/apply-push-rejected.js, src/apply-task.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { createFakeGitRunner } = require('./git-runner.js');
const { isNonFastForward, pushFailureResult } = require('./apply-push-rejected.js');

const REPO_ROOT = path.join(os.tmpdir(), `apply-push-rejected-test-repo-${process.pid}`);
const PIPELINE_DIR = REPO_ROOT;
// apply-task.js reads AGENT_MANAGER_REPO_ROOT when it is loaded and again inside some handlers: force it to this throwaway folder, never the ambient repo (as src/apply-task.test.js does).
process.env.AGENT_MANAGER_REPO_ROOT = REPO_ROOT;
const { applyTask, recordApplyOutcome } = require('./apply-task.js');
const NON_FF = " ! [rejected]        agent/test-task-1 -> agent/test-task-1 (non-fast-forward)\nerror: failed to push some refs";

function baseTask(overrides = {}) {
  return { id: 'test-task-1', domain: 'default', source: 'trouble_log', title: 'Test task', implementResponse: JSON.stringify({ mode: 'edit', file: 'foo.js', find: 'a', replace: 'b' }), ...overrides };
}

test.beforeEach(() => {
  fs.mkdirSync(REPO_ROOT, { recursive: true });
  fs.writeFileSync(path.join(REPO_ROOT, 'foo.js'), 'a');
});
test.after(() => { fs.rmSync(REPO_ROOT, { recursive: true, force: true }); });

test('isNonFastForward: the git messages for a branch with other history, and not a network or server failure', () => {
  assert.equal(isNonFastForward(new Error(NON_FF)), true);
  assert.equal(isNonFastForward(new Error('hint: Updates were rejected because the tip of your current branch is behind')), true);
  assert.equal(isNonFastForward(new Error('! [rejected] x -> x (fetch first)')), true);
  assert.equal(isNonFastForward('rejected (non-fast-forward)'), true);
  assert.equal(isNonFastForward(new Error('remote: fatal error in commit_refs_rules')), false);
  assert.equal(isNonFastForward(new Error('Could not resolve host: github.com')), false);
  assert.equal(isNonFastForward(new Error('')), false);
  assert.equal(isNonFastForward(null), false);
});

test('pushFailureResult: a server failure keeps the push pending with the old reason text; a non-fast-forward asks for a person and says why', () => {
  const blip = pushFailureResult('agent/x', new Error('Could not resolve host'), 'push failed after commit succeeded (kept local, not rolled back)');
  assert.deepEqual(blip, { succeeded: false, pushPending: true, branch: 'agent/x', reason: 'push failed after commit succeeded (kept local, not rolled back): Could not resolve host' });
  const rejected = pushFailureResult('agent/x', new Error(NON_FF), 'lead');
  assert.equal(rejected.succeeded, false);
  assert.equal(rejected.needsConfirmation, true);
  assert.equal(rejected.pushRejected, true);
  assert.equal(rejected.pushPending, undefined);
  assert.equal(rejected.branch, 'agent/x');
  assert.match(rejected.reason, /non-fast-forward/);
  assert.match(rejected.reason, /other history/);
  assert.match(rejected.reason, /kept on the local branch agent\/x/);
});

test('apply: a first push rejected as non-fast-forward is not pushed again and is not left pending', () => {
  const gitRunner = createFakeGitRunner({ failOn: 'push', failMessage: NON_FF, retryPushSucceeds: true });
  const result = applyTask(baseTask(), { repoRoot: REPO_ROOT, pipelineDir: PIPELINE_DIR, gitRunner });
  assert.equal(result.succeeded, false);
  assert.equal(result.pushRejected, true);
  assert.equal(result.needsConfirmation, true);
  assert.notEqual(result.pushPending, true);
  assert.equal(result.branch, 'agent/test-task-1');
  assert.ok(!gitRunner.calls.some((c) => c.name === 'retryPush'), 'no plain re-push of a branch the remote refused');
  assert.ok(!gitRunner.calls.some((c) => c.name === 'deleteBranch' && gitRunner.calls.indexOf(c) > gitRunner.calls.findIndex((x) => x.name === 'commit')), 'the commit is kept, not rolled back');
});

test('apply: a push that fails for a server or network reason still retries and still stays pending', () => {
  const gitRunner = createFakeGitRunner({ failOn: 'push', failMessage: 'Could not resolve host: github.com', retryPushSucceeds: false });
  const result = applyTask(baseTask(), { repoRoot: REPO_ROOT, pipelineDir: PIPELINE_DIR, gitRunner });
  assert.equal(result.pushPending, true);
  assert.ok(gitRunner.calls.some((c) => c.name === 'retryPush'));
  assert.equal(result.needsConfirmation, undefined);
});

test('apply: a kept branch whose push is now rejected as non-fast-forward stops being pushed on every pass', () => {
  const gitRunner = createFakeGitRunner({ existingBranches: ['agent/test-task-1'], failOn: 'push', failMessage: NON_FF });
  const task = baseTask({ status: 'retryable', history: [], pushPending: { branch: 'agent/test-task-1', since: '2026-12-16T11:40:00Z', lastError: 'x' } });
  const result = applyTask(task, { repoRoot: REPO_ROOT, pipelineDir: PIPELINE_DIR, gitRunner });
  assert.equal(result.pushRejected, true);
  assert.equal(result.needsConfirmation, true);
  assert.notEqual(result.pushPending, true);
  assert.match(result.reason, /non-fast-forward/);
});

test('record: the rejected push lands in awaiting-confirm with the reason, not retryable', () => {
  const task = baseTask({ history: [] });
  const result = pushFailureResult('agent/test-task-1', new Error(NON_FF), 'lead');
  assert.equal(recordApplyOutcome(task, result), 'awaiting-confirm');
  assert.equal(task.status, 'awaiting-confirm');
  assert.notEqual(task.status, 'retryable');
  assert.equal(task.pushPending, undefined);
});
