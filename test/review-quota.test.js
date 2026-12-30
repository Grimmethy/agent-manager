'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyPlanLimit, isDeferred } = require('../src/review-quota.js');

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const FUTURE = '2026-12-30T13:00:00.000Z';
const PAST = '2026-12-30T11:00:00.000Z';

function plan429(resetsAt) {
  const body = { error: 'plan-limit' };
  if (resetsAt !== undefined) body.resetsAt = resetsAt;
  return `Ollama HTTP 429: ${JSON.stringify(body)}`;
}

test('429 plan-limit with future resetsAt is QUOTA_WAIT with ISO deferUntil', () => {
  assert.deepEqual(classifyPlanLimit(plan429(FUTURE), NOW), {
    kind: 'QUOTA_WAIT',
    deferUntil: new Date(FUTURE).toISOString(),
  });
});

test('429 plan-limit with past resetsAt is OTHER', () => {
  assert.deepEqual(classifyPlanLimit(plan429(PAST), NOW), { kind: 'OTHER' });
});

test('resetsAt equal to nowMs is OTHER', () => {
  assert.deepEqual(classifyPlanLimit(plan429(new Date(NOW).toISOString()), NOW), { kind: 'OTHER' });
});

test('5xx with plan-limit body is OTHER', () => {
  const text = `Ollama HTTP 500: ${JSON.stringify({ error: 'plan-limit', resetsAt: FUTURE })}`;
  assert.deepEqual(classifyPlanLimit(text, NOW), { kind: 'OTHER' });
});

test('malformed JSON body is OTHER', () => {
  assert.deepEqual(classifyPlanLimit('Ollama HTTP 429: {"error":"plan-limit",', NOW), { kind: 'OTHER' });
});

test('missing resetsAt is OTHER', () => {
  assert.deepEqual(classifyPlanLimit(plan429(undefined), NOW), { kind: 'OTHER' });
});

test('unparseable resetsAt is OTHER', () => {
  assert.deepEqual(classifyPlanLimit(plan429('next tuesday-ish'), NOW), { kind: 'OTHER' });
});

test('429 with a different error name is OTHER', () => {
  const text = `Ollama HTTP 429: ${JSON.stringify({ error: 'rate-limit', resetsAt: FUTURE })}`;
  assert.deepEqual(classifyPlanLimit(text, NOW), { kind: 'OTHER' });
});

test('non-string input is OTHER', () => {
  assert.deepEqual(classifyPlanLimit(undefined, NOW), { kind: 'OTHER' });
  assert.deepEqual(classifyPlanLimit(null, NOW), { kind: 'OTHER' });
});

test('isDeferred is true only for a future parseable deferUntil', () => {
  assert.equal(isDeferred({ deferUntil: FUTURE }, NOW), true);
  assert.equal(isDeferred({ deferUntil: PAST }, NOW), false);
  assert.equal(isDeferred({ deferUntil: new Date(NOW).toISOString() }, NOW), false);
});

test('isDeferred is false for missing or unparseable deferUntil', () => {
  assert.equal(isDeferred({}, NOW), false);
  assert.equal(isDeferred(null, NOW), false);
  assert.equal(isDeferred({ deferUntil: 'not a date' }, NOW), false);
});
