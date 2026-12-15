'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Batch-apply network failures: a DNS or connect failure during the origin fetch is a retryable deferral, not a block.
// Every remote is stubbed. No test reaches the network or the Ollama host (127.0.0.1:11434).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-net-'));
process.env.HOME = path.join(SANDBOX, 'home');
process.env.AGENT_MANAGER_REPO_ROOT = path.join(SANDBOX, 'repo-root');
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.AGENT_MANAGER_REPO_ROOT, { recursive: true });

const { createFakeGitRunner } = require('../src/git-runner.js');
const { registerTaskSource, getRegisteredSource } = require('../src/task-source-registry.js');
const { applyDirectToMainBatch } = require('../src/lib/apply-main-batch.js');
const { recordApplyOutcome } = require('../src/apply-task.js');
const { isNetworkSignature } = require('../src/lib/transient-remote-error.js');

test.after(() => fs.rmSync(SANDBOX, { recursive: true, force: true }));

const DNS_ERR = `fatal: unable to access 'https://github.com/grimmethy/agent-manager.git/': Could not resolve host: github.com`;
const FORBIDDEN_ERR = `fatal: unable to access 'https://github.com/grimmethy/agent-manager.git/': The requested URL returned error: 403`;

function makeRepo(name, withOrigin) {
  const dir = path.join(SANDBOX, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  if (withOrigin) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/grimmethy/agent-manager.git']);
  return dir;
}

function probe(name) {
  if (!getRegisteredSource(name)) {
    registerTaskSource(name, {
      priority: 80,
      next: () => null,
      directToMain: true,
      apply: () => ({ skipped: true, reason: 'no code change needed' }),
    });
  }
  return name;
}

function mkTask(id, source) {
  return { id, domain: 'net_probe', source, title: 'net ' + id, implementResponse: '' };
}

// Fake runner whose fetchMain fails with the given git error and records that it was called.
function gitFetchThrows(message, state) {
  const g = createFakeGitRunner();
  g.fetchMain = () => { state.fetched = true; throw new Error(message); };
  return g;
}

// Mirrors the transient result safeApplyCall builds from a TransientRemoteError.
function transientResultFrom(err) {
  return { succeeded: false, transient: true, host: err.host, gitError: err.gitError, taskIds: err.taskIds, reason: 'batch deferred, remote unreachable: ' + err.message };
}

test('isNetworkSignature matches the DNS text and rejects the HTTP 403 text', () => {
  assert.equal(isNetworkSignature(DNS_ERR), true);
  assert.equal(isNetworkSignature(FORBIDDEN_ERR), false);
});

// Acceptance 1: a DNS failure during batch apply gives a retryable status, not blocked.
test('acceptance 1: DNS failure during batch apply is retryable, not blocked', () => {
  const repo = makeRepo('a1', true);
  const task = mkTask('net-a1', probe('net_a1'));
  const state = { fetched: false };
  let thrown = null;
  try { applyDirectToMainBatch([task], { repoRoot: repo, pipelineDir: repo, gitRunner: gitFetchThrows(DNS_ERR, state) }); } catch (e) { thrown = e; }
  assert.equal(state.fetched, true, 'the batch must reach the fetch');
  assert.ok(thrown && thrown.transient === true, 'the batch must throw a transient error');
  recordApplyOutcome(task, transientResultFrom(thrown));
  assert.equal(task.status, 'retryable');
  assert.equal(task.blockedStage, undefined);
  assert.equal(task.transientDeferrals, 1);
  assert.ok(JSON.stringify(task).includes('apply.deferred'), 'an apply.deferred history event must be recorded');
});

// Acceptance 2: once the network is back, the batch fetches and produces a result.
test('acceptance 2: restored network lets the batch fetch and produce a result', () => {
  const repo = makeRepo('a2', true);
  const task = mkTask('net-a2', probe('net_a2'));
  const g = createFakeGitRunner();
  const { results } = applyDirectToMainBatch([task], { repoRoot: repo, pipelineDir: repo, gitRunner: g });
  assert.ok(g.calls.some((c) => c.name === 'fetchMain'), 'the batch must run git fetch');
  assert.equal(results[task.id].succeeded, true);
});

// Acceptance 3: the diagnostic names the unreachable host and carries the original git error.
test('acceptance 3: the diagnostic names the unreachable host and the original git error', () => {
  const repo = makeRepo('a3', true);
  const state = { fetched: false };
  let thrown = null;
  try { applyDirectToMainBatch([mkTask('net-a3', probe('net_a3'))], { repoRoot: repo, pipelineDir: repo, gitRunner: gitFetchThrows(DNS_ERR, state) }); } catch (e) { thrown = e; }
  assert.ok(thrown, 'the batch must throw');
  assert.ok(thrown.message.includes('github.com'), 'message must name the host');
  assert.ok(thrown.message.includes('Could not resolve host: github.com'), 'message must carry the original git error');
});

// Protected: a local-only clone (no origin) never reaches the fetch.
test('local-only clone never reaches the fetch', () => {
  const repo = makeRepo('t4', false);
  const state = { fetched: false };
  const { results } = applyDirectToMainBatch([mkTask('net-t4', probe('net_t4'))], { repoRoot: repo, pipelineDir: repo, gitRunner: gitFetchThrows(DNS_ERR, state) });
  assert.equal(state.fetched, false);
  assert.equal(results['net-t4'].succeeded, true);
});

// Protected: a missing remote ref is a plain failure, rethrown unchanged, not deferred.
test('missing remote ref is rethrown unchanged, not deferred', () => {
  const repo = makeRepo('t5', true);
  const err = `fatal: couldn't find remote ref master`;
  const state = { fetched: false };
  assert.throws(
    () => applyDirectToMainBatch([mkTask('net-t5', probe('net_t5'))], { repoRoot: repo, pipelineDir: repo, gitRunner: gitFetchThrows(err, state) }),
    (e) => !e.transient && e.message === err
  );
});

// Protected: an HTTP 403 auth failure is rethrown unchanged, not deferred.
test('HTTP 403 auth failure is rethrown unchanged, not deferred', () => {
  const repo = makeRepo('t7', true);
  const state = { fetched: false };
  assert.throws(
    () => applyDirectToMainBatch([mkTask('net-t7', probe('net_t7'))], { repoRoot: repo, pipelineDir: repo, gitRunner: gitFetchThrows(FORBIDDEN_ERR, state) }),
    (e) => !e.transient && e.message === FORBIDDEN_ERR
  );
});

// Protected: a real merge conflict stays a per-task failure with conflictPaths, not a deferral.
test('a real merge conflict stays blocked with conflictPaths', () => {
  const repo = makeRepo('t6', true);
  const g = createFakeGitRunner();
  g.prepareStackedBranch = () => { throw new Error('conflicting paths: Docs/X_CANDIDATES.md (old tip kept on agent/triage-rescued-1)'); };
  const task = mkTask('net-t6', probe('net_t6'));
  const { results, conflict } = applyDirectToMainBatch([task], { repoRoot: repo, pipelineDir: repo, gitRunner: g });
  assert.equal(conflict, true);
  assert.equal(results[task.id].succeeded, false);
  assert.equal(results[task.id].conflictPaths, 'Docs/X_CANDIDATES.md');
  assert.equal(results[task.id].transient, undefined);
});
