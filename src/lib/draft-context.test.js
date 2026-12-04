'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runPreliminaryDecomposeGate } = require('./draft-context.js');

// Minimal mock ctx: runPreliminaryDecomposeGate only uses ctx.maybeLocked,
// ctx.resolvedCallIsLocal, and ctx.resolvedLocalCall inside the decompose branch.
// We spy on the decompose call by wrapping ctx.maybeLocked.
function makeMockCtx() {
  const calls = [];
  return {
    calls,
    maybeLocked: async (_isLocal, fn, _pass) => {
      const result = await fn();
      calls.push(result);
      return result;
    },
    resolvedCallIsLocal: true,
    resolvedLocalCall: () => ({ text: '', subTasks: [] }),
  };
}

test('skips decompose for a feature-forge raised task', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge:remove-the-unused-pause-claude-switch/FF-1' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false (not decompose)');
  assert.equal(ctx.calls.length, 0, 'decompose pass must not run');
});

test('still runs decompose for a non-feature-forge fresh adhoc task', async () => {
  const task = {
    promptContext: { raisedFrom: 'adhoc:human-filed-task' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'no subTasks -> gate returns false after decompose');
  assert.equal(ctx.calls.length, 1, 'decompose pass must run exactly once');
});

test('still runs decompose when raisedFrom lacks the feature-forge: prefix', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge-no-colon/task' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false');
  assert.equal(ctx.calls.length, 1, 'decompose pass must still run');
});

test('skips decompose for feature-forge raisedFrom with nested path', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge:src/lib/foo.js/bar-item/FF-3' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false');
  assert.equal(ctx.calls.length, 0, 'decompose pass must not run');
});

test('skips decompose when raisedFrom is exactly the prefix', async () => {
  const task = {
    promptContext: { raisedFrom: 'feature-forge:' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false');
  assert.equal(ctx.calls.length, 0, 'decompose pass must not run');
});
