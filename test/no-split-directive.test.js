'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
// The gate reads repo file sizes through getConfig(), which needs the repo root; the checkout root is the parent of test/.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || path.resolve(__dirname, '..');
const { runPreliminaryDecomposeGate } = require('../src/lib/draft-context.js');

// Fixture-only ctx: no network, no model.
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

const DO_NOT_SPLIT_SKIP_RE = /preliminary size check skipped -- do-not-split \(line \d+\)/;

test('a Do NOT split directive in the task text skips the size check and records the line', async () => {
  const task = {
    id: 'HUB0004-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Goal\nDo NOT split this.' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate must return false (no split)');
  assert.equal(ctx.calls.length, 0, 'size check must not run');
  const lines = (task.history || []).filter((h) => DO_NOT_SPLIT_SKIP_RE.test(h.detail || ''));
  assert.equal(lines.length, 1, 'exactly one do-not-split skip line');
  assert.match(lines[0].detail, /do-not-split \(line 2\)/);
});

test('the phrase quoted in backticks does not skip the size check', async () => {
  const task = {
    id: 'HUB0005-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Use the `Do NOT split` marker' },
  };
  const ctx = makeMockCtx();
  await runPreliminaryDecomposeGate(task, ctx);
  const lines = (task.history || []).filter((h) => DO_NOT_SPLIT_SKIP_RE.test(h.detail || ''));
  assert.equal(lines.length, 0, 'no do-not-split skip line');
  assert.ok(ctx.calls.length >= 1, 'size check was reached');
});
