'use strict';

// Tests for src/lib/infra-refusal-streak.js. Pure helpers only: no network, no model host.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isConnectionRefused, createRefusalStreak, REFUSAL_THRESHOLD_N } = require('./infra-refusal-streak.js');

const REFUSED = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:80' };
const OTHER = { code: 'ETIMEDOUT', message: 'timed out' };

test('isConnectionRefused detects refusals by code, cause.code, and message', () => {
  assert.equal(isConnectionRefused({ code: 'ECONNREFUSED' }), true);
  assert.equal(isConnectionRefused({ cause: { code: 'ECONNREFUSED' } }), true);
  assert.equal(isConnectionRefused({ message: 'connect ECONNREFUSED 127.0.0.1:80' }), true);
});

test('isConnectionRefused rejects other errors', () => {
  assert.equal(isConnectionRefused({ code: 'ETIMEDOUT' }), false);
  assert.equal(isConnectionRefused(null), false);
  assert.equal(isConnectionRefused({}), false);
});

test('threshold is 3', () => {
  assert.equal(REFUSAL_THRESHOLD_N, 3);
});

test('streak returns true on the third consecutive refusal', () => {
  const s = createRefusalStreak();
  assert.equal(s.record(REFUSED), false);
  assert.equal(s.record(REFUSED), false);
  assert.equal(s.record(REFUSED), true);
});

test('a non-refusal resets the streak', () => {
  const s = createRefusalStreak();
  s.record(REFUSED);
  s.record(REFUSED);
  assert.equal(s.record(OTHER), false);
  assert.equal(s.record(REFUSED), false);
  assert.equal(s.record(REFUSED), false);
  assert.equal(s.record(REFUSED), true);
});

test('reset clears the count', () => {
  const s = createRefusalStreak();
  s.record(REFUSED);
  s.record(REFUSED);
  s.reset();
  assert.equal(s.record(REFUSED), false);
});
