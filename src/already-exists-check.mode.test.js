'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mode } = require('./already-exists-check.js');

test('unset or empty AGENT_MANAGER_CLOSE_EXISTING defaults to dry-run', () => {
  assert.equal(mode({}), 'dry-run');
  assert.equal(mode({ AGENT_MANAGER_CLOSE_EXISTING: '' }), 'dry-run');
  assert.equal(mode({ AGENT_MANAGER_CLOSE_EXISTING: '   ' }), 'dry-run');
});

test('recognised values are accepted after trim and lowercase', () => {
  assert.equal(mode({ AGENT_MANAGER_CLOSE_EXISTING: 'on' }), 'on');
  assert.equal(mode({ AGENT_MANAGER_CLOSE_EXISTING: ' OFF ' }), 'off');
  assert.equal(mode({ AGENT_MANAGER_CLOSE_EXISTING: 'dry-run' }), 'dry-run');
});

test('an unrecognised non-empty value throws and names the variable and the value', () => {
  assert.throws(
    () => mode({ AGENT_MANAGER_CLOSE_EXISTING: 'onn' }),
    (err) => err instanceof Error && err.message.includes('AGENT_MANAGER_CLOSE_EXISTING') && err.message.includes('onn'),
  );
});
