'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
// The gate reads repo file sizes through getConfig(), which needs the repo root; the checkout root is the parent of src/.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || path.resolve(__dirname, '..', '..');
const { runPreliminaryDecomposeGate } = require('./draft-context.js');

// Fixture-only ctx: no network, no model. The gate must not reach the decompose pass for these tasks.
function makeMockCtx() {
  const calls = [];
  return {
    calls,
    maybeLocked: async (_isLocal, fn) => {
      const result = await fn();
      calls.push(result);
      return result;
    },
    resolvedCallIsLocal: true,
    resolvedLocalCall: async () => ({ response: '' }),
  };
}

const SKIP_RE = /size check was skipped because the task was rejected before/;

test('a task rejected before writes exactly one rejected-before skip line', async () => {
  const task = {
    id: 'HUB0001-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task' },
    localRejectCount: 1,
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false (no split)');
  assert.equal(ctx.calls.length, 0, 'decompose pass must not run');
  const lines = (task.history || []).filter((h) => SKIP_RE.test(h.detail || ''));
  assert.equal(lines.length, 1, 'exactly one rejected-before skip line');
  assert.match(lines[0].detail, /preliminary size check was skipped because the task was rejected before \(HUB0001-fixture\)/);
});

test('a task with prior rejection feedback also writes exactly one rejected-before skip line', async () => {
  const task = {
    id: 'HUB0002-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task' },
    priorRejectionFeedback: ['the split missed the UI'],
  };
  const ctx = makeMockCtx();
  await runPreliminaryDecomposeGate(task, ctx);
  const lines = (task.history || []).filter((h) => SKIP_RE.test(h.detail || ''));
  assert.equal(lines.length, 1, 'exactly one rejected-before skip line');
});

test('a task whose only mark is adhocResolution decompose writes no rejected-before line', async () => {
  const task = {
    id: 'HUB0003-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task' },
    adhocResolution: 'decompose',
  };
  const ctx = makeMockCtx();
  await runPreliminaryDecomposeGate(task, ctx);
  const lines = (task.history || []).filter((h) => SKIP_RE.test(h.detail || ''));
  assert.equal(lines.length, 0, 'no rejected-before line for a decompose resolution');
});

// Fixture split: the decompose-check call returns these pieces, so no model runs.
function splitCtx(subTasks) {
  return {
    maybeLocked: async (_isLocal, fn, label) => (label === 'decompose-check' ? { subTasks } : fn()),
    resolvedCallIsLocal: true,
    resolvedLocalCall: async () => ({ response: '' }),
  };
}
const GRILL_CODE = { title: 'Create the grill round module', rawText: 'Create src/lib/grill-round.js with the round logic.', files: ['src/lib/grill-round.js'] };
const GRILL_TESTS = { title: 'Add tests for the grill round module', rawText: 'Write src/lib/grill-round.test.js covering the round logic.', files: ['src/lib/grill-round.test.js'] };
const GRILL_WIRE = { title: 'Wire the grill round into the dashboard', rawText: 'Call the round from src/dashboard/grill.js.', files: ['src/dashboard/grill.js'] };

test('a code piece plus its tests piece folds to one piece: the split is dropped and the task builds', async () => {
  const task = { id: 'HUB0004-fixture', promptContext: { raisedFrom: 'adhoc:human-filed-task' } };
  const result = await runPreliminaryDecomposeGate(task, splitCtx([GRILL_CODE, GRILL_TESTS]));
  assert.equal(result, false, 'gate must return false (build, no split)');
  assert.notEqual(task.adhocResolution, 'decompose');
  const lines = (task.history || []).filter((h) => /split dropped: one code piece after folding its tests/.test(h.detail || ''));
  assert.equal(lines.length, 1, 'exactly one split-dropped history line');
});

test('two code pieces plus one tests piece: two pieces go on, the tests are in the first piece text', async () => {
  const task = { id: 'HUB0005-fixture', promptContext: { raisedFrom: 'adhoc:human-filed-task' } };
  const result = await runPreliminaryDecomposeGate(task, splitCtx([GRILL_CODE, GRILL_WIRE, GRILL_TESTS]));
  assert.equal(result, true, 'gate must return true (decomposed)');
  assert.equal(task.subTaskProposals.length, 2, 'two folded pieces');
  assert.match(task.subTaskProposals[0].rawText, /Write src\/lib\/grill-round\.test\.js covering the round logic\./);
});

test('a split without tests-only pieces is passed on unchanged', async () => {
  const subs = [GRILL_CODE, GRILL_WIRE];
  const task = { id: 'HUB0006-fixture', promptContext: { raisedFrom: 'adhoc:human-filed-task' } };
  const result = await runPreliminaryDecomposeGate(task, splitCtx(subs));
  assert.equal(result, true, 'gate must return true (decomposed)');
  assert.deepEqual(task.subTaskProposals, subs);
});
