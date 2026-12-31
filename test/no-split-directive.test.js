'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
// The gate reads repo file sizes through getConfig(), which needs the repo root; the checkout root is the parent of test/.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || path.resolve(__dirname, '..');
const {
  runPreliminaryDecomposeGate,
  decomposeDraftRefusal,
  refuseDecomposeDraft,
} = require('../src/lib/draft-context.js');
const { MAX_LOCAL_REJECT_RETRIES } = require('../src/reject-retry-check.js');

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
const REFUSED_RE = /adhoc: decompose draft refused -- Do NOT split at line \d+/;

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

test('the phrase quoted in double quotation marks does not skip the size check', async () => {
  const task = {
    id: 'HUB0006-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'The docs say "Do NOT split" for pieces' },
  };
  const ctx = makeMockCtx();
  await runPreliminaryDecomposeGate(task, ctx);
  const lines = (task.history || []).filter((h) => DO_NOT_SPLIT_SKIP_RE.test(h.detail || ''));
  assert.equal(lines.length, 0, 'no do-not-split skip line');
  assert.ok(ctx.calls.length >= 1, 'size check was reached');
  assert.equal(decomposeDraftRefusal(task), null, 'quoted phrase is not a directive');
});

test('text without the phrase still reaches the size check and is not refused', async () => {
  const task = {
    id: 'HUB0007-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Add a retry to the uploader.' },
  };
  const ctx = makeMockCtx();
  await runPreliminaryDecomposeGate(task, ctx);
  assert.ok(ctx.calls.length >= 1, 'size check was reached');
  assert.equal(decomposeDraftRefusal(task), null, 'no refusal for plain text');
});

test('a decompose draft for directive text is refused, names the line, and the task is not rejected', () => {
  const task = {
    id: 'HUB0008-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Goal\nDo NOT split this.' },
    history: [],
  };
  const refusal = decomposeDraftRefusal(task);
  assert.deepEqual(refusal, { line: 2 });
  const result = refuseDecomposeDraft(task, refusal);
  assert.equal(result, false, 'first refusal builds the task whole');
  const lines = task.history.filter((h) => REFUSED_RE.test(h.detail || ''));
  assert.equal(lines.length, 1, 'one refusal line in history');
  assert.match(lines[0].detail, /at line 2/);
  assert.equal(task.adhocResolution, undefined, 'decompose outcome not set');
  assert.equal(task.subTaskProposals, undefined, 'no sub-tasks applied');
  assert.equal(task.rejected, undefined, 'task not rejected');
  assert.equal(task.dismissed, undefined, 'task not dismissed');
  assert.equal(task.archived, undefined, 'task not archived');
});

test('repeated refusals reach the limit and ask the owner through needsClarification', () => {
  const task = {
    id: 'HUB0009-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Goal\nDo NOT split this.' },
    history: [],
  };
  let last;
  for (let n = 1; n <= MAX_LOCAL_REJECT_RETRIES; n += 1) {
    last = refuseDecomposeDraft(task, decomposeDraftRefusal(task));
  }
  assert.equal(last.needsClarification, true, 'limit reached asks the owner');
  assert.equal(task.needsClarification.reason, 'design-decision');
  assert.equal(task.rejected, undefined, 'still not rejected');
});

test('finished-commit request goes to the lane whole: no size check, no split', async () => {
  const task = {
    id: 'HUB0010-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'apply commit 1a2b3c4d' },
  };
  const ctx = makeMockCtx();
  const result = await runPreliminaryDecomposeGate(task, ctx);
  assert.equal(result, false, 'gate returns false (no split)');
  assert.equal(ctx.calls.length, 0, 'size check must not run');
  assert.equal(task.adhocResolution, undefined, 'no decompose outcome');
  assert.equal(task.subTaskProposals, undefined, 'no sub-tasks');
});

// Added cases: a directive on line 3 (catches a hardcoded line number, e.g. `line: 2`), plain text with no skip line, and a directive that
// shares its line with other words (must still report line 1).
test('a directive on line 3 is reported as line 3 in the skip line and the refusal', async () => {
  const task = {
    id: 'HUB0011-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Goal\nScope\nDo NOT split this.' },
    history: [],
  };
  const ctx = makeMockCtx();
  await runPreliminaryDecomposeGate(task, ctx);
  const skipLines = task.history.filter((h) => DO_NOT_SPLIT_SKIP_RE.test(h.detail || ''));
  assert.equal(skipLines.length, 1, 'one do-not-split skip line');
  assert.match(skipLines[0].detail, /do-not-split \(line 3\)/);
  assert.deepEqual(decomposeDraftRefusal(task), { line: 3 }, 'refusal names line 3');
});

test('plain text records no do-not-split skip line and reaches the size check', async () => {
  const task = {
    id: 'HUB0012-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Add a retry to the uploader.' },
    history: [],
  };
  const ctx = makeMockCtx();
  await runPreliminaryDecomposeGate(task, ctx);
  const skipLines = task.history.filter((h) => /do-not-split/.test(h.detail || ''));
  assert.equal(skipLines.length, 0, 'no do-not-split skip line for plain text');
  assert.ok(ctx.calls.length >= 1, 'size check was reached');
});

test('a directive sharing its line with other words is still line 1', () => {
  const task = {
    id: 'HUB0013-fixture',
    promptContext: { raisedFrom: 'adhoc:human-filed-task', rawText: 'Do NOT split the uploader.' },
  };
  assert.deepEqual(decomposeDraftRefusal(task), { line: 1 }, 'directive is line 1');
});
