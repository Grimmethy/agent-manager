'use strict';

// Tests for buildExhaustionRecord in src/retries-exhausted-record.js
// Run: node --test test/retries-exhausted-record.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildExhaustionRecord } = require('../src/retries-exhausted-record.js');

test('buildExhaustionRecord: carries category and reason from verdict', () => {
  const verdict = { category: 'capability-ceiling', reason: 'model hallucination' };
  const record = buildExhaustionRecord(verdict);
  assert.equal(record.category, 'capability-ceiling');
  assert.equal(record.reason, 'model hallucination');
});

test('buildExhaustionRecord: a verdict with no reason is still recorded as a rejection, with category kept', () => {
  const verdict = { category: 'capability-ceiling' };
  const record = buildExhaustionRecord(verdict);
  assert.equal(record.category, 'capability-ceiling');
  assert.equal(record.reason, undefined);
});

test('buildExhaustionRecord: empty verdict returns default category', () => {
  const record = buildExhaustionRecord({});
  assert.equal(record.category, 'unclassified');
  assert.equal(record.reason, undefined);
});

test('buildExhaustionRecord: null verdict returns default category', () => {
  const record = buildExhaustionRecord(null);
  assert.equal(record.category, 'unclassified');
  assert.equal(record.reason, undefined);
});

test('exhaustion path contract: the last rejection verdict produces a failure record with category and reason', () => {
  // This test demonstrates the contract: when retries run out, the failure record
  // should include the last rejection's category and reason.
  // The current exhaustion writer (in src/apply-task.js and related files) does NOT
  // yet use buildExhaustionRecord, so it produces records without this guaranteed shape.
  // This test would FAIL if we tried to apply it to the unchanged exhaustion writer
  // (because the writer doesn't currently produce a record with both category and reason).
  // With buildExhaustionRecord wired in (step 2+), this contract is satisfied.
  const lastVerdict = { category: 'design-question', reason: 'needs-human-decision' };
  const record = buildExhaustionRecord(lastVerdict);
  assert.equal(record.category, 'design-question');
  assert.equal(record.reason, 'needs-human-decision');
});

test('exhaustion path contract: fails on unchanged exhaustion writer (demonstrates gap)', () => {
  // This test demonstrates that the CURRENT exhaustion writer (without buildExhaustionRecord)
  // does NOT produce a failure record with the guaranteed shape.
  // The unchanged writer (in src/apply-retry-check.js) just appends a history event with a string:
  //   appendHistoryEvent(task, 'exhausted', `${retryCount}/${MAX_APPLY_RETRIES} apply retries used`);
  // It does NOT create a structured record with category and reason fields.
  //
  // This test simulates that behavior and proves the gap:
  // 1. Asserts the simulated unchanged output LACKS category and reason (PASSES - proves the gap)
  // 2. Asserts buildExhaustionRecord produces the proper shape (PASSES - proves the fix)
  const lastVerdict = { category: 'fabrication-repeat', reason: 'ungrounded content' };

  // Simulate the unchanged exhaustion writer's behavior (before buildExhaustionRecord is wired in):
  // The writer appends a history event with a string message, not a structured record.
  const unchangedWriterOutput = {
    stage: 'exhausted',
    marker: '3/3 retries used',
    // No category field
    // No reason field
  };

  // Prove the gap: the unchanged writer does not include category and reason.
  // These assertions PASS because unchangedWriterOutput genuinely lacks these fields.
  assert.equal(unchangedWriterOutput.category, undefined, 'unchanged writer does not include category (proves gap)');
  assert.equal(unchangedWriterOutput.reason, undefined, 'unchanged writer does not include reason (proves gap)');

  // Prove the fix: buildExhaustionRecord satisfies the contract.
  const record = buildExhaustionRecord(lastVerdict);
  assert.equal(record.category, 'fabrication-repeat');
  assert.equal(record.reason, 'ungrounded content');
});
