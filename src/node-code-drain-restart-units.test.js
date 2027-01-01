'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { restartUnits, workerUnits } = require('./node-code-drain.js');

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

test('entries are trimmed of surrounding whitespace', () => {
  const env = { AGENT_MANAGER_CODE_RESTART_UNITS: ' am-a.service , am-b.service ' };
  assert.deepEqual(restartUnits(env), ['am-a.service', 'am-b.service']);
});

test('empty entries are dropped', () => {
  const env = { AGENT_MANAGER_CODE_RESTART_UNITS: 'am-a.service,,am-b.service,' };
  assert.deepEqual(restartUnits(env), ['am-a.service', 'am-b.service']);
});

test('default is a fresh copy: mutating a result does not change the next call', () => {
  const first = restartUnits({});
  first.push('am-extra.service');
  assert.deepEqual(restartUnits({}), ['am-node-pull.service']);
});

test('workerUnits: unset returns no units', () => {
  assert.deepEqual(workerUnits({}), []);
});

test('workerUnits: trims entries and drops empty ones', () => {
  const env = { AGENT_MANAGER_CODE_RESTART_WORKER_UNITS: ' am-node-worker-a.service ,,am-node-worker-b.service, ' };
  assert.deepEqual(workerUnits(env), ['am-node-worker-a.service', 'am-node-worker-b.service']);
});
