// Tests for merge-error-message.js (2026-11-05, unmerged-branches-409).
// Run with: node --test python/dashboard/static/js/merge-error-message.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeErrorMessage } = require('./merge-error-message.js');

test('returns body.reason when present', () => {
  assert.equal(mergeErrorMessage(409, { reason: 'y' }), 'y');
});

test('returns body.error when present (no reason)', () => {
  assert.equal(mergeErrorMessage(409, { error: 'x' }), 'x');
});

test('returns body.description when present (no reason/error)', () => {
  assert.equal(mergeErrorMessage(409, { description: 'd' }), 'd');
});

test('returns body.message when present (no reason/error/description)', () => {
  assert.equal(mergeErrorMessage(409, { message: 'm' }), 'm');
});

test('falls through reason to error', () => {
  assert.equal(mergeErrorMessage(409, { reason: '', error: 'x' }), 'x');
});

test('returns HTTP <status> for empty body', () => {
  assert.equal(mergeErrorMessage(409, {}), 'HTTP 409');
});

test('returns HTTP <status> for null body', () => {
  assert.equal(mergeErrorMessage(409, null), 'HTTP 409');
});

test('returns HTTP <status> for non-object body', () => {
  assert.equal(mergeErrorMessage(409, 'string'), 'HTTP 409');
  assert.equal(mergeErrorMessage(409, 42), 'HTTP 409');
});

test('apply-lock reason text is returned exactly', () => {
  const applyLockReason = 'the pipeline is mid-apply, try again in a few seconds';
  assert.equal(mergeErrorMessage(409, { reason: applyLockReason }), applyLockReason);
});
