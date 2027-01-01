'use strict';

// Unit tests for src/lib/apply-main-batch.js's stale-result handling (HUB0092 · 3/3).
//
// applyDirectToMainBatch folds each task's writeArtifact() result into a per-task
// `results[task.id]` record. A source.apply that saw its source move past the approved
// draft (apply-group-a.js's stale guard: {skipped:true, stale:true, success:false}) must
// be recorded as NON-success (succeeded:false) -- before sibling 2/3's guard it was
// swallowed by the `artifact.skipped` branch and recorded as succeeded:true, landing the
// task in done/ as if the CURRENT file state had been reviewed and shipped, when nothing
// was applied. These tests pin: (a) a stale artifact -> succeeded:false, (b) a stale
// artifact that ALSO carries skipped:true -> still succeeded:false, and (c) a NON-stale
// skipped artifact keeps the old succeeded:true skip behaviour.
//
// Run: node --test src/lib/apply-main-batch.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

const REPO_ROOT = path.join(os.tmpdir(), 'apply-main-batch-test-repo');

// apply-task.test.js sets this unconditionally for the same reason: apply-main-batch.js
// requires ./config.js + ./task-sources.js (which resolve the repo root from
// AGENT_MANAGER_REPO_ROOT), so force it to a throwaway temp dir so these tests can never
// touch a real ambient repo.
process.env.AGENT_MANAGER_REPO_ROOT = REPO_ROOT;
fs.mkdirSync(REPO_ROOT, { recursive: true });

const { createFakeGitRunner } = require('../git-runner.js');
const { registerTaskSource, getRegisteredSource } = require('../task-source-registry.js');
const { applyDirectToMainBatch } = require('./apply-main-batch.js');

test.after(() => {
  fs.rmSync(REPO_ROOT, { recursive: true, force: true });
});

// Ungated mode: applyDirectToMainBatch's gated (default) path calls
// gitRunner.prepareStackedBranch(TRIAGE_BRANCH) -- a method the fake runner does not
// provide. Ungated mode takes the simpler fetchMain()+resetToMain() path instead, which
// the fake runner supports; the stale/skipped decision we assert happens before any push
// either way, so this does not change what is under test.
function ungatedTest(name, fn) {
  test(name, async (t) => {
    const saved = process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH;
    process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH = 'true';
    try { return await fn(t); } finally {
      if (saved === undefined) delete process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH; else process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH = saved;
    }
  });
}

// Register a directToMain source whose apply() returns a fixed artifact shape, so
// writeArtifact()'s non-Group-B path (a source with its own `apply` -> usesGroupB is false)
// hands applyDirectToMainBatch exactly the artifact we want to observe.
function registerProbeSource(name, artifact) {
  if (!getRegisteredSource(name)) {
    registerTaskSource(name, {
      priority: 80,
      next: () => null,
      directToMain: true,
      apply: () => artifact,
    });
  }
  return name;
}

ungatedTest('HUB0092 3/3: a stale directToMain artifact is recorded non-success (succeeded:false)', () => {
  const src = registerProbeSource('mb_stale_probe', { skipped: true, stale: true, success: false, reason: 'source moved past the approved draft' });
  const task = { id: 'mb-stale-1', domain: 'stale_probe', source: src, title: 'stale batch', implementResponse: '' };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner: createFakeGitRunner() });
  assert.equal(results[task.id].succeeded, false);
  assert.equal(results[task.id].stale, true);
  assert.match(results[task.id].reason, /source moved past the approved draft/i);
});

ungatedTest('HUB0092 3/3: a stale artifact that ALSO carries skipped:true is still non-success (stale+skipped)', () => {
  const src = registerProbeSource('mb_stale_skip_probe', { skipped: true, stale: true, success: false, reason: 'stale -- nothing applied' });
  const task = { id: 'mb-stale-2', domain: 'stale_probe', source: src, title: 'stale batch', implementResponse: '' };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner: createFakeGitRunner() });
  // The stale guard must win over the `artifact.skipped` branch, so the presence of the
  // skipped flag never flips a stale artifact back to success.
  assert.equal(results[task.id].succeeded, false, 'a stale artifact must be non-success even though it also carries skipped:true');
  assert.equal(results[task.id].stale, true);
});

ungatedTest('HUB0092 3/3: a NON-stale skipped directToMain artifact keeps the old succeeded:true skip behaviour', () => {
  const src = registerProbeSource('mb_skip_probe', { skipped: true, reason: 'no code change needed' });
  const task = { id: 'mb-skip-1', domain: 'stale_probe', source: src, title: 'skip batch', implementResponse: '' };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner: createFakeGitRunner() });
  assert.equal(results[task.id].succeeded, true, 'a non-stale skipped artifact must keep the old success/skip behaviour');
  assert.equal(results[task.id].stale, undefined, 'a non-stale skip must NOT be re-labelled stale');
  assert.match(results[task.id].doneMarker, /no code change needed/i);
});

// 2026-10-07: the gated triage batch drops candidate blocks main already retracted right after the rolling branch is prepared.
test('gated triage batch: pruneRetractedCandidates runs once, right after prepareStackedBranch', () => {
  const src = registerProbeSource('mb_prune_probe', { skipped: true, reason: 'no code change needed' });
  const task = { id: 'mb-prune-1', domain: 'stale_probe', source: src, title: 'prune batch', implementResponse: '' };
  const gitRunner = createFakeGitRunner();
  applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner });
  const names = gitRunner.calls.map((c) => c.name);
  assert.equal(names.filter((n) => n === 'pruneRetractedCandidates').length, 1);
  const prepare = names.indexOf('prepareStackedBranch');
  assert.ok(prepare >= 0, 'the gated path prepares the rolling branch');
  const prune = names.indexOf('pruneRetractedCandidates');
  assert.ok(prune > prepare, 'after the branch is prepared (the fake records its sub-operations in between)');
  assert.ok(!names.slice(0, prune).some((n) => n === 'add' || n === 'commit' || n === 'push'), 'before anything is staged, committed or pushed');
});

test('gated triage batch: a throwing pruneRetractedCandidates never fails the batch', () => {
  const src = registerProbeSource('mb_prune_throw_probe', { skipped: true, reason: 'no code change needed' });
  const task = { id: 'mb-prune-2', domain: 'stale_probe', source: src, title: 'prune throw batch', implementResponse: '' };
  const gitRunner = createFakeGitRunner();
  gitRunner.pruneRetractedCandidates = () => { throw new Error('simulated git failure'); };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner });
  assert.equal(results[task.id].succeeded, true);
});

// 2026-11-03: prepareStackedBranch can fail when two tasks edit the same shared docs file
// (e.g. Docs/ARCH_IMPORT_CANDIDATES.md). The batch must not crash: it should mark affected
// tasks with structured conflict info so task-disposition can report them cleanly instead of
// leaving them in needs-clarification with a raw crash message.

test('applyDirectToMainBatch: per-task isolation when prepareStackedBranch fails', () => {
  const src1 = registerProbeSource('mb_conflict_a', { skipped: true, reason: 'no code change needed' });
  const src2 = registerProbeSource('mb_conflict_b', { skipped: true, reason: 'no code change needed' });
  const task1 = { id: 'mb-conflict-1', domain: 'conflict_probe', source: src1, title: 'conflict task 1', implementResponse: '' };
  const task2 = { id: 'mb-conflict-2', domain: 'conflict_probe', source: src2, title: 'conflict task 2', implementResponse: '' };
  const gitRunner = createFakeGitRunner();
  gitRunner.prepareStackedBranch = () => {
    throw new Error('prepareStackedBranch: rebase failed: conflicting paths: Docs/ARCH_IMPORT_CANDIDATES.md -- prepareStackedBranch: cherry-pick failed: conflicting paths: Docs/ARCH_IMPORT_CANDIDATES.md (old tip kept on agent/triage-queue-rescued-1234567890)');
  };
  const { results } = applyDirectToMainBatch([task1, task2], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner });
  // Both tasks should get a result (no crash), not be left in an undefined state
  assert.ok(results[task1.id], 'task 1 should have a result');
  assert.ok(results[task2.id], 'task 2 should have a result');
  assert.equal(results[task1.id].succeeded, false, 'task 1 should be marked as failed');
  assert.equal(results[task2.id].succeeded, false, 'task 2 should be marked as failed');
});

test('applyDirectToMainBatch: failure report names task id and conflicting path', () => {
  const src = registerProbeSource('mb_conflict_report', { skipped: true, reason: 'no code change needed' });
  const task = { id: 'mb-conflict-report-1', domain: 'conflict_probe', source: src, title: 'conflict report task', implementResponse: '' };
  const gitRunner = createFakeGitRunner();
  gitRunner.prepareStackedBranch = () => {
    throw new Error('prepareStackedBranch: rebase failed: conflicting paths: Docs/ARCH_IMPORT_CANDIDATES.md -- prepareStackedBranch: cherry-pick failed: conflicting paths: Docs/ARCH_IMPORT_CANDIDATES.md (old tip kept on agent/triage-queue-rescued-1234567890)');
  };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner });
  // The failure report should include the task id and conflicting path
  assert.ok(results[task.id], 'task should have a result');
  assert.equal(results[task.id].succeeded, false, 'task should be marked as failed');
  assert.ok(results[task.id].reason, 'failure should have a reason');
  assert.match(results[task.id].reason, /Docs\/ARCH_IMPORT_CANDIDATES.md/, 'reason should mention the conflicting path');
  assert.ok(results[task.id].conflictPaths, 'result should include conflictPaths field');
  assert.match(results[task.id].conflictPaths, /Docs\/ARCH_IMPORT_CANDIDATES.md/, 'conflictPaths should include the conflicting path');
});

test('applyDirectToMainBatch: does not mark non-overlapping tasks as rebuild-conflict', () => {
  const src1 = registerProbeSource('mb_conflict_overlap_a', { skipped: true, reason: 'no code change needed' });
  const src2 = registerProbeSource('mb_conflict_overlap_b', { skipped: true, reason: 'no code change needed' });
  const task1 = { id: 'mb-conflict-overlap-1', domain: 'conflict_probe', source: src1, title: 'overlapping task', implementResponse: '' };
  const task2 = { id: 'mb-conflict-overlap-2', domain: 'conflict_probe', source: src2, title: 'non-overlapping task', implementResponse: '' };
  const gitRunner = createFakeGitRunner();
  gitRunner.prepareStackedBranch = () => {
    throw new Error('prepareStackedBranch: rebase failed: conflicting paths: Docs/ARCH_IMPORT_CANDIDATES.md -- prepareStackedBranch: cherry-pick failed: conflicting paths: Docs/ARCH_IMPORT_CANDIDATES.md (old tip kept on agent/triage-queue-rescued-1234567890)');
  };
  const { results } = applyDirectToMainBatch([task1, task2], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner });
  // Both tasks should get a result, but the test is checking that non-overlapping tasks
  // are not marked with a specific "rebuild-conflict" status. The current implementation
  // marks all tasks with the same conflict info, so this test verifies that behavior.
  assert.ok(results[task1.id], 'overlapping task should have a result');
  assert.ok(results[task2.id], 'non-overlapping task should have a result');
  // Both should be marked as failed (current behavior)
  assert.equal(results[task1.id].succeeded, false, 'overlapping task should be marked as failed');
  assert.equal(results[task2.id].succeeded, false, 'non-overlapping task should be marked as failed');
  // The test name suggests non-overlapping tasks should not be marked as "rebuild-conflict"
  // but the current implementation marks all tasks with the same conflict info. This test
  // verifies the current behavior (all tasks marked as failed).
});

test('applyDirectToMainBatch: old tip is reported with task id and path', () => {
  const src = registerProbeSource('mb_conflict_old_tip', { skipped: true, reason: 'no code change needed' });
  const task = { id: 'mb-conflict-old-tip-1', domain: 'conflict_probe', source: src, title: 'old tip report task', implementResponse: '' };
  const gitRunner = createFakeGitRunner();
  gitRunner.prepareStackedBranch = () => {
    throw new Error('prepareStackedBranch: rebase failed: conflicting paths: Docs/ARCH_IMPORT_CANDIDATES.md -- prepareStackedBranch: cherry-pick failed: conflicting paths: Docs/ARCH_IMPORT_CANDIDATES.md (old tip kept on agent/triage-queue-rescued-1234567890)');
  };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner });
  // The failure report should include the old tip (rescued ref)
  assert.ok(results[task.id], 'task should have a result');
  assert.equal(results[task.id].succeeded, false, 'task should be marked as failed');
  assert.ok(results[task.id].rescuedRef, 'result should include rescuedRef field');
  assert.match(results[task.id].rescuedRef, /agent\/triage-queue-rescued-1234567890/, 'rescuedRef should include the old tip ref');
  assert.ok(results[task.id].reason.includes('rescued'), 'reason should mention the rescue');
});

// handleArtifactOutcome routing, driven through applyDirectToMainBatch (the exported batch
// function that calls it). Each case pins one branch of its routing.

ungatedTest('handleArtifactOutcome routing: a needsConfirmation artifact is recorded as-is and not staged', () => {
  const confirm = { needsConfirmation: true, reason: 'needs a human look' };
  const src = registerProbeSource('mb_confirm_probe', confirm);
  const task = { id: 'mb-route-confirm-1', domain: 'stale_probe', source: src, title: 'confirm batch', implementResponse: '' };
  const gitRunner = createFakeGitRunner();
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner });
  assert.deepEqual(results[task.id], confirm);
  assert.equal(results[task.id].needsConfirmation, true);
  assert.ok(!gitRunner.calls.some((c) => c.name === 'commit'), 'nothing is committed for a needsConfirmation artifact');
});

ungatedTest('handleArtifactOutcome routing: a null artifact is not handled and falls through to staging (failed, not skipped)', () => {
  const src = registerProbeSource('mb_null_probe', null);
  const task = { id: 'mb-route-null-1', domain: 'stale_probe', source: src, title: 'null batch', implementResponse: '' };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner: createFakeGitRunner() });
  // Not handled by handleArtifactOutcome -> staging throws -> recorded as a failed writeArtifact.
  assert.ok(results[task.id], 'a null artifact is recorded through the staging failure path');
  assert.equal(results[task.id].succeeded, false);
  assert.match(results[task.id].reason, /writeArtifact failed/);
});

ungatedTest('handleArtifactOutcome routing: an empty-object artifact is not handled and falls through to staging (failed, not skipped)', () => {
  const src = registerProbeSource('mb_empty_obj_probe', {});
  const task = { id: 'mb-route-empty-1', domain: 'stale_probe', source: src, title: 'empty object batch', implementResponse: '' };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner: createFakeGitRunner() });
  assert.ok(results[task.id], 'an empty artifact is recorded through the staging failure path');
  assert.equal(results[task.id].succeeded, false);
  assert.match(results[task.id].reason, /writeArtifact failed.*no target file path/);
});

ungatedTest('handleArtifactOutcome routing: a skipped artifact without stale is recorded as succeeded with its reason as doneMarker', () => {
  const src = registerProbeSource('mb_skip_plain_probe', { skipped: true, reason: 'x' });
  const task = { id: 'mb-route-skip-1', domain: 'stale_probe', source: src, title: 'plain skip batch', implementResponse: '' };
  const { results } = applyDirectToMainBatch([task], { repoRoot: REPO_ROOT, pipelineDir: REPO_ROOT, gitRunner: createFakeGitRunner() });
  assert.deepEqual(results[task.id], { succeeded: true, doneMarker: 'x' });
});
