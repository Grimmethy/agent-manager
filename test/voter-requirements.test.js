'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkVoters } = require('../src/voter-requirements.js');

const REQUIRED = { reasoning: true, inputModalities: ['text'], contextLength: 8000 };

function voter(id, over) {
  return Object.assign({ id, reasoning: true, inputModalities: ['text', 'image'], contextLength: 16000 }, over);
}

test('a voter missing a required capability is fail', () => {
  const out = checkVoters(
    [voter('no-reasoning', { reasoning: false }), voter('no-text', { inputModalities: ['image'] })],
    REQUIRED
  );
  assert.deepEqual(out, [
    { id: 'no-reasoning', status: 'fail' },
    { id: 'no-text', status: 'fail' },
  ]);
});

test('a voter below the minimum contextLength is fail', () => {
  assert.deepEqual(checkVoters([voter('short', { contextLength: 4000 })], REQUIRED), [
    { id: 'short', status: 'fail' },
  ]);
});

test('a voter with null for a required field is unverified', () => {
  assert.deepEqual(checkVoters([voter('null-ctx', { contextLength: null })], REQUIRED), [
    { id: 'null-ctx', status: 'unverified' },
  ]);
});

test('a fully qualified voter passes', () => {
  assert.deepEqual(checkVoters([voter('ok')], REQUIRED), [{ id: 'ok', status: 'pass' }]);
});
