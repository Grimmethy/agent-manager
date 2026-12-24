'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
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
