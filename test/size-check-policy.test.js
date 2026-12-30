'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
 const { decideSizeCheck } = require('../src/lib/size-check-policy.js');

test('global-off when AGENT_MANAGER_PRELIMINARY_DECOMPOSE is false', () => {
  assert.deepEqual(
    decideSizeCheck('x', { AGENT_MANAGER_PRELIMINARY_DECOMPOSE: 'false' }),
    { run: false, reason: 'global-off' },
  );
});

test('only the literal false disables; 0 or unset does not', () => {
  assert.deepEqual(
    decideSizeCheck('claude-sonnet-x', { AGENT_MANAGER_PRELIMINARY_DECOMPOSE: '0' }),
    { run: true, reason: null },
  );
  assert.deepEqual(decideSizeCheck('claude-sonnet-x', {}), { run: true, reason: null });
});

test('default haiku prefix skips the check', () => {
  assert.deepEqual(decideSizeCheck('claude-haiku-5-5', {}), { run: false, reason: 'haiku-model' });
});

test('non-haiku model runs the check', () => {
  assert.deepEqual(decideSizeCheck('claude-sonnet-x', {}), { run: true, reason: null });
});

test('empty and undefined models run the check', () => {
  assert.deepEqual(decideSizeCheck('', {}), { run: true, reason: null });
  assert.deepEqual(decideSizeCheck(undefined, {}), { run: true, reason: null });
});

test('custom prefix from env is honoured', () => {
  const env = { AGENT_MANAGER_SIZE_CHECK_SKIP_MODEL_PREFIX: 'gpt-mini' };
  assert.deepEqual(decideSizeCheck('gpt-mini-1', env), { run: false, reason: 'haiku-model' });
  assert.deepEqual(decideSizeCheck('claude-haiku-5-5', env), { run: true, reason: null });
});

test('empty prefix value falls back to claude-haiku', () => {
  const env = { AGENT_MANAGER_SIZE_CHECK_SKIP_MODEL_PREFIX: '' };
  assert.deepEqual(decideSizeCheck('claude-haiku-5-5', env), { run: false, reason: 'haiku-model' });
  assert.deepEqual(decideSizeCheck('claude-sonnet-x', env), { run: true, reason: null });
});

test('global-off wins over haiku-model', () => {
  assert.deepEqual(
    decideSizeCheck('claude-haiku-5-5', { AGENT_MANAGER_PRELIMINARY_DECOMPOSE: 'false' }),
    { run: false, reason: 'global-off' },
  );
});
