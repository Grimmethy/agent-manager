'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { decideEscalation } = require('../src/escalation-gate.js');
const { attemptFingerprint } = require('../src/attempt-blocker.js');
const { logPipelineEvent, readPipelineHistory } = require('../src/pipeline-history.js');

let tempDir;
beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'escalation-gate-'));
});
afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const HEAD = 'abc123';
const FP_A = attemptFingerprint('spec A', HEAD);
const FP_B = attemptFingerprint('spec B', HEAD);

test('a spec-mismatch stop with an unchanged fingerprint leaves the tier unchanged and does not escalate', () => {
  const first = decideEscalation({ currentFingerprint: FP_A, lastFingerprint: null, blockerCategory: 'layout-mismatch', tier: 1 });
  assert.equal(first.escalate, true);
  const second = decideEscalation({ currentFingerprint: FP_A, lastFingerprint: FP_A, blockerCategory: 'layout-mismatch', tier: 1 });
  assert.equal(second.escalate, false);
  assert.equal(second.nextTier, 1);
});

test('an identical spec-conflict blocker is marked repeat-blocker and is not counted as progress', () => {
  const result = decideEscalation({ currentFingerprint: FP_A, lastFingerprint: FP_A, blockerCategory: 'unresolved-design', tier: 2 });
  assert.equal(result.record.outcome, 'repeat-blocker');
  assert.notEqual(result.record.outcome, 'progress');
  assert.equal(result.escalate, false);
  assert.equal(result.nextTier, 2);
});

test('a changed fingerprint on a spec conflict is progress and escalates', () => {
  const result = decideEscalation({ currentFingerprint: FP_B, lastFingerprint: FP_A, blockerCategory: 'layout-mismatch', tier: 1 });
  assert.equal(result.record.outcome, 'progress');
  assert.equal(result.escalate, true);
  assert.equal(result.nextTier, 2);
});

test('a null fingerprint never counts as identical', () => {
  const currentNull = attemptFingerprint('spec A', null);
  const lastNull = attemptFingerprint('spec A', null);
  const result = decideEscalation({ currentFingerprint: currentNull, lastFingerprint: lastNull, blockerCategory: 'layout-mismatch', tier: 0 });
  assert.equal(result.record.outcome, 'progress');
  assert.equal(result.escalate, true);
});

test('each attempt produces one record, and logPipelineEvent writes one line per attempt', () => {
  const attempts = [
    decideEscalation({ currentFingerprint: FP_A, lastFingerprint: null, blockerCategory: 'layout-mismatch', tier: 0 }),
    decideEscalation({ currentFingerprint: FP_A, lastFingerprint: FP_A, blockerCategory: 'layout-mismatch', tier: 1 }),
    decideEscalation({ currentFingerprint: FP_B, lastFingerprint: FP_A, blockerCategory: 'other', tier: 1 }),
  ];
  for (const a of attempts) {
    assert.equal(logPipelineEvent(tempDir, 'escalation-attempt', { ...a.record }), true);
  }
  const lines = readPipelineHistory(tempDir, { type: 'escalation-attempt' });
  assert.equal(lines.length, attempts.length);
  assert.deepEqual(lines.map((l) => l.outcome), ['progress', 'repeat-blocker', 'progress']);
  assert.deepEqual(lines.map((l) => l.tier), [0, 1, 1]);
});

test('a missing-data-source blocker across repeated attempts signals exactly one clarification request and never raises the tier', () => {
  let requested = false;
  let signals = 0;
  let tier = 1;
  for (let i = 0; i < 4; i += 1) {
    const result = decideEscalation({
      currentFingerprint: FP_A, lastFingerprint: FP_A, blockerCategory: 'missing-data-source',
      tier, clarificationAlreadyRequested: requested,
    });
    if (result.signal === 'clarification-request') { signals += 1; requested = true; }
    assert.equal(result.escalate, false);
    assert.equal(result.nextTier, 1);
    tier = result.nextTier;
  }
  assert.equal(signals, 1);
  assert.equal(tier, 1);
});
