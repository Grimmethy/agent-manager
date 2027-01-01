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

// For each blank spec value, re-registering keeps the stored value of that field.
function assertBlankKeeps(field, stored, blanks) {
  for (const blank of blanks) {
    const env = tempEnv();
    registerNode({ id: 'node-blank', [field]: stored }, env);
    const { record } = registerNode({ id: 'node-blank', [field]: blank }, env);
    assert.deepStrictEqual(record[field], stored, `${field} = ${JSON.stringify(blank)} should keep ${JSON.stringify(stored)}`);
  }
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

test('re-registering with only an id keeps both stored hourlyPrice and startTimeout', () => {
  const env = tempEnv();
  registerNode({ id: 'node-h', hourlyPrice: 0.42, startTimeout: 90 }, env);
  const { record } = registerNode({ id: 'node-h' }, env);
  assert.strictEqual(record.hourlyPrice, 0.42);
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

test('a blank address (empty or null) keeps the stored address', () => {
  assertBlankKeeps('address', '10.0.0.6', ['', null]);
});

test('a blank gpu (empty or null) keeps the stored gpu', () => {
  assertBlankKeeps('gpu', 'RTX 3090', ['', null]);
});

test('a blank cores (empty or null) keeps the stored cores', () => {
  assertBlankKeeps('cores', 4, ['', null]);
});

test('a blank ramGb (empty or null) keeps the stored ramGb', () => {
  assertBlankKeeps('ramGb', 15, ['', null]);
});

test('a blank concurrencyCap (empty or null) keeps the stored concurrencyCap', () => {
  assertBlankKeeps('concurrencyCap', 2, ['', null]);
});

test('a blank hourlyPrice (empty or null) keeps the stored hourlyPrice', () => {
  assertBlankKeeps('hourlyPrice', 0.42, ['', null]);
});

test('a blank startTimeout (empty or null) keeps the stored startTimeout', () => {
  assertBlankKeeps('startTimeout', 90, ['', null]);
});

test('a blank allowedProviders (empty list or null) keeps the stored list', () => {
  assertBlankKeeps('allowedProviders', ['cloud', 'local'], [[], null]);
});

test('a non-blank cores still replaces the stored one, and a non-positive one still throws', () => {
  const env = tempEnv();
  registerNode({ id: 'node-g', cores: 4 }, env);
  assert.strictEqual(registerNode({ id: 'node-g', cores: 8 }, env).record.cores, 8);
  assert.throws(() => registerNode({ id: 'node-g', cores: -1 }, env), /cores must be a positive number/);
});
