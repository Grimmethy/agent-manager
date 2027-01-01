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

// Do NOT split: the gate skips the size check (no decompose call), records the skip with the directive's line.
const { decomposeDraftRefusal, refuseDecomposeDraft } = require('./draft-context.js');
const { MAX_LOCAL_REJECT_RETRIES } = require('../reject-retry-check.js');

test('an unquoted Do NOT split line skips the size check and names the line in history', async () => {
  const task = { id: 'HUB0007-fixture', promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Goal\nDo NOT split this.' } };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false (build whole)');
  assert.equal(ctx.calls.length, 0, 'decompose pass must not run');
  const lines = (task.history || []).filter((h) => /do-not-split \(line 2\)/.test(h.detail || ''));
  assert.equal(lines.length, 1, 'exactly one do-not-split skip line naming line 2');
});

test('a Do NOT split mention only inside quotation marks behaves as today: the split is still applied', async () => {
  const subs = [GRILL_CODE, GRILL_WIRE];
  const task = { id: 'HUB0008-fixture', promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'He wrote "Do NOT split" in the notes' } };
  const result = await runPreliminaryDecomposeGate(task, splitCtx(subs));
  assert.equal(result, true, 'gate must return true (decomposed, as today)');
  assert.deepEqual(task.subTaskProposals, subs);
  assert.equal((task.history || []).filter((h) => /do-not-split/.test(h.detail || '')).length, 0, 'no do-not-split skip line');
});

test('a Do NOT split mention only inside backticks writes no do-not-split skip line', async () => {
  const subs = [GRILL_CODE, GRILL_WIRE];
  const task = { id: 'HUB0012-fixture', promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Use the `Do NOT split` marker in the notes' } };
  await runPreliminaryDecomposeGate(task, splitCtx(subs));
  assert.equal((task.history || []).filter((h) => /do-not-split/.test(h.detail || '')).length, 0, 'no do-not-split skip line');
});

test('decomposeDraftRefusal: forbidden text gives its line, quoted-only text gives null', () => {
  assert.deepEqual(decomposeDraftRefusal({ promptContext: { rawText: 'Goal\nDo NOT split.' } }), { line: 2 });
  assert.equal(decomposeDraftRefusal({ promptContext: { rawText: 'Use the `Do NOT split` marker' } }), null);
});

test('a refused decompose draft records a reason that names the line and stays on the lane', () => {
  const task = { id: 'HUB0009-fixture', history: [] };
  const out = refuseDecomposeDraft(task, { line: 3 });
  assert.equal(out, false, 'first refusal builds the task whole');
  const lines = task.history.filter((h) => /Do NOT split at line 3 \(refusal 1\//.test(h.detail || ''));
  assert.equal(lines.length, 1, 'refusal history line names line 3');
});

test('after the refusal limit the task stops with a question to the operator, and tasks keep separate counts', () => {
  const a = { id: 'HUB0010-fixture', history: [] };
  const b = { id: 'HUB0011-fixture', history: [] };
  let last = false;
  for (let i = 0; i < MAX_LOCAL_REJECT_RETRIES && !(last && last.needsClarification); i++) last = refuseDecomposeDraft(a, { line: 2 });
  assert.equal(last.needsClarification, true, 'limit reached: needsClarification');
  assert.equal(a.needsClarification.reason, 'design-decision');
  refuseDecomposeDraft(b, { line: 2 });
  const bRefusals = b.history.filter((h) => /Do NOT split at line 2 \(refusal 1\//.test(h.detail || ''));
  assert.equal(bRefusals.length, 1, 'task B has its own count: refusal 1');
});
