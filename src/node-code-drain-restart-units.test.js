'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { restartUnits } = require('./node-code-drain.js');

test('both units set: returns both, in order', () => {
  const env = { AGENT_MANAGER_CODE_RESTART_UNITS: 'am-node-pull.service,am-site-traffic-monitor.service' };
  assert.deepEqual(restartUnits(env), ['am-node-pull.service', 'am-site-traffic-monitor.service']);
});

test('unset: returns only the default am-node-pull.service', () => {
  assert.deepEqual(restartUnits({}), ['am-node-pull.service']);
});

test('empty value: returns no units', () => {
  assert.deepEqual(restartUnits({ AGENT_MANAGER_CODE_RESTART_UNITS: '' }), []);
});
