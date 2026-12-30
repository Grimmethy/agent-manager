'use strict';

// Tests for src/plan-truncation-gate.js -- the UNKNOWN hunk gate.
// Mirrors the node --test convention used by src/prompts-prior-rejection.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  checkUnknownHunks,
  applyUnknownHunkGate,
  HUNK_UNKNOWN_RE,
} = require('./plan-truncation-gate.js');

// ---- checkUnknownHunks: the core pattern check ----

test('checkUnknownHunks returns blocked false for empty string', () => {
  const result = checkUnknownHunks('');
  assert.equal(result.blocked, false);
  assert.deepEqual(result.lines, []);
});

test('checkUnknownHunks returns blocked false for non-string input', () => {
  assert.equal(checkUnknownHunks(null).blocked, false);
  assert.equal(checkUnknownHunks(undefined).blocked, false);
  assert.equal(checkUnknownHunks(123).blocked, false);
  assert.equal(checkUnknownHunks({}).blocked, false);
});

test('checkUnknownHunks blocks when draft has NO CORRECTNESS ISSUES and UNKNOWN hunk line', () => {
  const draft = `## Hunk Review

hunk #1: OK
hunk 2: UNKNOWN
hunk 3: OK

## Verdict

NO CORRECTNESS ISSUES`;
  const result = checkUnknownHunks(draft);
  assert.equal(result.blocked, true);
  assert.ok(result.lines.length >= 1);
  assert.ok(result.lines[0].includes('hunk 2: UNKNOWN'));
});

test('checkUnknownHunks does not block when draft has UNKNOWN hunk but NO CORRECTNESS ISSUES is absent', () => {
  const draft = `## Hunk Review

hunk #1: UNKNOWN
hunk 2: OK

## Verdict

Needs work: hunk 1 is UNKNOWN`;
  const result = checkUnknownHunks(draft);
  assert.equal(result.blocked, false);
  assert.deepEqual(result.lines, []);
});

test('checkUnknownHunks does not block when draft has NO CORRECTNESS ISSUES but no UNKNOWN hunk lines', () => {
  const draft = `## Hunk Review

hunk #1: OK
hunk 2: OK

## Verdict

NO CORRECTNESS ISSUES`;
  const result = checkUnknownHunks(draft);
  assert.equal(result.blocked, false);
  assert.deepEqual(result.lines, []);
});

test('checkUnknownHunks protects legitimate prose mentioning UNKNOWN or truncated', () => {
  // The task's own rawText mentions "UNKNOWN hunk" and "truncation" but is legitimate
  const draft = `All four contrast tasks burn 3× (plan+implement) on the same truncation-induced "UNKNOWN hunk" rejection

The blocking reason is identical in shape across Contrasts 1–4: the plan admits hunks are "UNKNOWN — truncated," yet the draft still emits "NO CORRECTNESS ISSUES," and the reviewer correctly rejects.`;
  const result = checkUnknownHunks(draft);
  assert.equal(result.blocked, false, 'must not block on prose mentioning UNKNOWN/truncated');
});

test('checkUnknownHunks protects hunk 2: OK with UNKNOWN_VERDICT in code comment', () => {
  const draft = `// hunk 2: OK (see UNKNOWN_VERDICT constant in src/review.js)
hunk 2: OK

NO CORRECTNESS ISSUES`;
  const result = checkUnknownHunks(draft);
  assert.equal(result.blocked, false, 'the word boundary after UNKNOWN prevents false match');
});

test('checkUnknownHunks handles various separator styles', () => {
  const cases = [
    { draft: 'hunk #1: UNKNOWN\nNO CORRECTNESS ISSUES', shouldBlock: true },
    { draft: 'hunk 2 - UNKNOWN\nNO CORRECTNESS ISSUES', shouldBlock: true },
    { draft: 'hunk 3:  UNKNOWN  \nNO CORRECTNESS ISSUES', shouldBlock: true },
    { draft: 'Hunk 4 — UNKNOWN\nNO CORRECTNESS ISSUES', shouldBlock: true },
    { draft: 'hunk 5: OK\nNO CORRECTNESS ISSUES', shouldBlock: false },
  ];
  for (const { draft, shouldBlock } of cases) {
    const result = checkUnknownHunks(draft);
    assert.equal(result.blocked, shouldBlock, `draft: ${JSON.stringify(draft)}`);
  }
});

test('checkUnknownHunks regex matches the pattern from the task criteria', () => {
  // The task requires: /hunk\s*#?\s*\d+\s*[:\-—–]+\s*UNKNOWN\b/i
  // This is exactly HUNK_UNKNOWN_RE
  assert.ok(HUNK_UNKNOWN_RE instanceof RegExp);
  assert.ok(HUNK_UNKNOWN_RE.test('hunk #1: UNKNOWN'));
  assert.ok(!HUNK_UNKNOWN_RE.test('hunk 2: OK'));
  assert.ok(!HUNK_UNKNOWN_RE.test('UNKNOWN hunk'));
});

// ---- applyUnknownHunkGate: the full gate with logging ----

test('applyUnknownHunkGate returns null when draft passes', () => {
  const log = () => {
    throw new Error('log should not be called for passing draft');
  };
  const result = applyUnknownHunkGate({
    draftText: 'hunk 1: OK\nNO CORRECTNESS ISSUES',
    taskId: 'task-123',
    pipelineDir: '/tmp/pipeline',
    log,
  });
  assert.equal(result, null);
});

test('applyUnknownHunkGate returns blocked outcome when draft fails', () => {
  let logCalled = false;
  let logArgs = null;
  const log = (pipelineDir, type, entry) => {
    logCalled = true;
    logArgs = { pipelineDir, type, entry };
  };
  const result = applyUnknownHunkGate({
    draftText: 'hunk 1: UNKNOWN\nNO CORRECTNESS ISSUES',
    taskId: 'task-456',
    pipelineDir: '/tmp/pipeline',
    log,
  });
  assert.ok(logCalled, 'log must be called when blocking');
  assert.equal(logArgs.type, 'truncation-gate');
  assert.equal(logArgs.entry.taskId, 'task-456');
  assert.ok(logArgs.entry.lines.length >= 1);
  assert.equal(result.outcome, 'blocked');
  assert.ok(result.blockedReason.includes('unverified hunk(s):'));
  assert.ok(!result.blockedReason.includes('truncated'), 'reason must not contain "truncated"');
});

test('applyUnknownHunkGate uses default logPipelineEvent when log not provided', () => {
  // This should not throw -- it uses the default log
  const result = applyUnknownHunkGate({
    draftText: 'hunk 1: UNKNOWN\nNO CORRECTNESS ISSUES',
    taskId: 'task-789',
    pipelineDir: '/tmp/pipeline',
  });
  assert.equal(result.outcome, 'blocked');
});

test('applyUnknownHunkGate catches log errors and still blocks', () => {
  const log = () => {
    throw new Error('log failure simulation');
  };
  const result = applyUnknownHunkGate({
    draftText: 'hunk 1: UNKNOWN\nNO CORRECTNESS ISSUES',
    taskId: 'task-000',
    pipelineDir: '/tmp/pipeline',
    log,
  });
  // Should still block even though log failed
  assert.equal(result.outcome, 'blocked');
});

test('applyUnknownHunkGate handles non-string draftText gracefully', () => {
  const log = () => {};
  const result = applyUnknownHunkGate({
    draftText: null,
    taskId: 'task-111',
    pipelineDir: '/tmp/pipeline',
    log,
  });
  assert.equal(result, null);
});

// ---- Integration: the protected cases from the task ----

test('protected case: task rawText with UNKNOWN and truncation mentions', () => {
  const rawText = `All four contrast tasks burn 3× (plan+implement) on the same truncation-induced "UNKNOWN hunk" rejection

The blocking reason is identical in shape across Contrasts 1–4: the plan admits hunks are "UNKNOWN — truncated," yet the draft still emits "NO CORRECTNESS ISSUES," and the reviewer correctly rejects. A single deterministic pre-draft check (grep the plan text for /UNKNOWN|truncated/i and, if present, force the verdict template to enumerate per-hunk justification or auto-block) would have short-circuited all 12 model calls (~$0.55, ~25 min wall-time) before the implement pass ever ran.`;
  const result = checkUnknownHunks(rawText);
  assert.equal(result.blocked, false, 'task rawText must not be blocked');
});

test('protected case: priorVerdictBlock truncation cap discussion', () => {
  const text = `priorVerdictBlock caps the total reasons text at 1500 characters. The cap truncated the reasons list and added an ellipsis marker.`;
  const result = checkUnknownHunks(text);
  assert.equal(result.blocked, false, 'prose about truncation must not be blocked');
});

test('real block case: UNKNOWN hunk with NO CORRECTNESS ISSUES verdict', () => {
  const draft = `## Hunk Review

hunk #1: OK
hunk 2: UNKNOWN — truncated
hunk 3: OK

## Verdict

NO CORRECTNESS ISSUES`;
  const result = checkUnknownHunks(draft);
  assert.equal(result.blocked, true);
  assert.ok(result.lines.some((l) => l.includes('hunk 2')));
});
