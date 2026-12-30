'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { registerNode } = require('../src/node-registry.js');

function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-registry-register-'));
  return { AGENT_MANAGER_NODES_DIR: dir, HOME: dir };
}

test('re-register without an address keeps the stored address', () => {
  const env = tempEnv();
  registerNode({ id: 'node-a', address: '10.0.0.5' }, env);
  const { record } = registerNode({ id: 'node-a' }, env);
  assert.strictEqual(record.address, '10.0.0.5');
});

test('re-register without cores, ramGb, gpu, providers or cap keeps them', () => {
  const env = tempEnv();
  registerNode({ id: 'node-b', cores: 8, ramGb: 32, gpu: 'rtx', allowedProviders: ['cloud'], concurrencyCap: 3 }, env);
  const { record } = registerNode({ id: 'node-b' }, env);
  assert.strictEqual(record.cores, 8);
  assert.strictEqual(record.ramGb, 32);
  assert.strictEqual(record.gpu, 'rtx');
  assert.deepStrictEqual(record.allowedProviders, ['cloud']);
  assert.strictEqual(record.concurrencyCap, 3);
});

test('a never-set address stays blank on first registration and re-registration', () => {
  const env = tempEnv();
  const first = registerNode({ id: 'node-c' }, env);
  assert.strictEqual(first.record.address, '');
  const second = registerNode({ id: 'node-c' }, env);
  assert.strictEqual(second.record.address, '');
});

test('an explicit address in the spec overwrites the stored one', () => {
  const env = tempEnv();
  registerNode({ id: 'node-d', address: '10.0.0.5' }, env);
  const { record } = registerNode({ id: 'node-d', address: '10.0.0.9' }, env);
  assert.strictEqual(record.address, '10.0.0.9');
});
