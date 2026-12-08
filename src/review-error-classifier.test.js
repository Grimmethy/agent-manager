'use strict';

// Tests for src/review-error-classifier.js.
//
// Deterministic, no I/O, no timers. HOME and state paths set to temp dirs
// (although the classifier itself does no I/O, tests that exercise callers
// would need this).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifyReviewError } = require('../src/review-error-classifier.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-classifier-test-'));

test('returns transient-infra-outage for network errors', () => {
  const cases = [
    { error: new Error('connect ECONNREFUSED 127.0.0.1:11434'), expected: 'transient-infra-outage' },
    { error: new Error('ETIMEDOUT'), expected: 'transient-infra-outage' },
    { error: new Error('socket hang up'), expected: 'transient-infra-outage' },
    { error: new Error('fetch failed'), expected: 'transient-infra-outage' },
    { error: new Error('EAI_AGAIN'), expected: 'transient-infra-outage' },
    { error: new Error('ENOTFOUND'), expected: 'transient-infra-outage' },
    { error: new Error('EHOSTUNREACH'), expected: 'transient-infra-outage' },
    { error: new Error('ENETUNREACH'), expected: 'transient-infra-outage' },
    { error: new Error('bad gateway'), expected: 'transient-infra-outage' },
    { error: new Error('service unavailable'), expected: 'transient-infra-outage' },
    { error: new Error("model 'llama3' not found"), expected: 'transient-infra-outage' },
    { error: new Error('502 bad proxy'), expected: 'transient-infra-outage' },
    { error: new Error('503'), expected: 'transient-infra-outage' },
    { timedOut: true, expected: 'transient-infra-outage' },
  ];
  for (const { error, timedOut, expected } of cases) {
    const result = classifyReviewError({ error, timedOut });
    assert.equal(result.classification, expected, `expected ${expected} for error: ${error || timedOut}`);
    assert.ok(result.detail, 'detail must never be empty');
  }
});

test('returns non-transient-error for 4xx statuses', () => {
  const cases = [
    { status: 400, expected: 'non-transient-error', cause: 'bad-request' },
    { status: 401, expected: 'non-transient-error', cause: 'auth-or-config' },
    { status: 403, expected: 'non-transient-error', cause: 'auth-or-config' },
    { status: 404, expected: 'non-transient-error', cause: 'auth-or-config' },
    { status: 413, expected: 'non-transient-error', cause: 'oversized-input' },
    { status: 422, expected: 'non-transient-error', cause: 'bad-request' },
    { status: 429, expected: 'non-transient-error', cause: 'bad-request' },
    { status: 499, expected: 'non-transient-error', cause: 'bad-request' },
  ];
  for (const { status, expected, cause } of cases) {
    const result = classifyReviewError({ status });
    assert.equal(result.classification, expected, `expected ${expected} for status ${status}`);
    assert.equal(result.cause, cause, `expected cause ${cause} for status ${status}`);
    assert.ok(result.detail, 'detail must never be empty');
  }
});

test('returns non-transient-error for empty 2xx response body', () => {
  const result = classifyReviewError({ status: 200, body: '' });
  assert.equal(result.classification, 'non-transient-error');
  assert.equal(result.cause, 'empty-response');
  assert.ok(result.detail, 'detail must never be empty');
});

test('returns non-transient-error for whitespace-only 2xx body', () => {
  const result = classifyReviewError({ status: 200, body: '   \n  ' });
  assert.equal(result.classification, 'non-transient-error');
  assert.equal(result.cause, 'empty-response');
});

test('detail is never empty for undefined error', () => {
  const result = classifyReviewError({});
  assert.ok(result.detail, 'detail must not be empty for empty inputs');
});

test('detail is never empty for null error', () => {
  const result = classifyReviewError({ error: null });
  assert.ok(result.detail, 'detail must not be empty for null error');
});

test('detail is never empty for empty string error', () => {
  const result = classifyReviewError({ error: '' });
  assert.ok(result.detail, 'detail must not be empty for empty string error');
});

test('detail falls back through error.message, String(error), status, then default', () => {
  const withMessage = classifyReviewError({ error: new Error('real cause') });
  assert.equal(withMessage.detail, 'real cause');

  const stringy = classifyReviewError({ error: 'just a string' });
  assert.equal(stringy.detail, 'just a string');

  const statusOnly = classifyReviewError({ status: 500 });
  assert.equal(statusOnly.detail, 'HTTP 500');

  const nothing = classifyReviewError({});
  assert.equal(nothing.detail, 'no error detail returned by review call');
});

test('unknown classification for unrecognized errors', () => {
  const result = classifyReviewError({ error: new Error('some weird internal error') });
  assert.equal(result.classification, 'unknown');
  assert.equal(result.detail, 'some weird internal error');
});

test('5xx is transient infra outage', () => {
  const result = classifyReviewError({ status: 500 });
  assert.equal(result.classification, 'transient-infra-outage');
});

test('3xx is unknown (not transient, not clearly non-transient)', () => {
  const result = classifyReviewError({ status: 302 });
  assert.equal(result.classification, 'unknown');
});
