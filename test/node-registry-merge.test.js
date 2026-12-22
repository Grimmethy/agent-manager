'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { registerNode } = require('../src/node-registry.js');

function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-registry-merge-'));
  return { AGENT_MANAGER_NODES_DIR: dir, HOME: dir };
}

test('re-registering with no address keeps the old address', () => {
  const env = tempEnv();
  registerNode({ id: 'node-a', address: '10.0.0.5' }, env);
  const { record } = registerNode({ id: 'node-a' }, env);
  assert.strictEqual(record.address, '10.0.0.5');
});

test('re-registering with no hourlyPrice keeps the stored hourlyPrice', () => {
  const env = tempEnv();
  registerNode({ id: 'node-b', hourlyPrice: 0.42 }, env);
  const { record } = registerNode({ id: 'node-b' }, env);
  assert.strictEqual(record.hourlyPrice, 0.42);
});

test('re-registering with no startTimeout keeps the stored startTimeout', () => {
  const env = tempEnv();
  registerNode({ id: 'node-c', startTimeout: 90 }, env);
  const { record } = registerNode({ id: 'node-c' }, env);
  assert.strictEqual(record.startTimeout, 90);
});

test('re-registering with allowedProviders undefined keeps the stored list', () => {
  const env = tempEnv();
  registerNode({ id: 'node-d', allowedProviders: ['cloud', 'local'] }, env);
  const { record } = registerNode({ id: 'node-d', allowedProviders: undefined }, env);
  assert.deepStrictEqual(record.allowedProviders, ['cloud', 'local']);
});

test('an explicit hourlyPrice in the spec overwrites the stored one', () => {
  const env = tempEnv();
  registerNode({ id: 'node-e', hourlyPrice: 0.42 }, env);
  const { record } = registerNode({ id: 'node-e', hourlyPrice: 0.9 }, env);
  assert.strictEqual(record.hourlyPrice, 0.9);
});
