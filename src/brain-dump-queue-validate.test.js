'use strict';

// Run: node --test src/brain-dump-queue-validate.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { BrainDumpQueueCorruptError, validateBrainDumpItem } = require('./brain-dump-queue-validate.js');

function brainDumpEntry(overrides = {}) {
  return { id: 'bd-1', capturedAt: '2026-07-22T00:00:00.000Z', rawText: 'original', status: 'captured', ...overrides };
}

test('BrainDumpQueueCorruptError is an Error with the expected name', () => {
  const err = new BrainDumpQueueCorruptError('bad queue');
  assert.ok(err instanceof Error);
  assert.ok(err instanceof BrainDumpQueueCorruptError);
  assert.equal(err.name, 'BrainDumpQueueCorruptError');
  assert.equal(err.message, 'bad queue');
});

test('validateBrainDumpItem accepts a complete item', () => {
  assert.equal(validateBrainDumpItem(brainDumpEntry()), true);
  assert.equal(validateBrainDumpItem(brainDumpEntry({ serial: 3 })), true);
});

test('validateBrainDumpItem rejects an item missing any required field', () => {
  for (const field of ['id', 'capturedAt', 'rawText', 'status']) {
    const item = brainDumpEntry();
    delete item[field];
    assert.equal(validateBrainDumpItem(item), false, `missing ${field}`);
  }
});

test('validateBrainDumpItem rejects wrong types on required fields and a non-number serial', () => {
  assert.equal(validateBrainDumpItem(brainDumpEntry({ rawText: 42 })), false);
  assert.equal(validateBrainDumpItem(brainDumpEntry({ status: null })), false);
  assert.equal(validateBrainDumpItem(brainDumpEntry({ serial: '3' })), false);
});

test('validateBrainDumpItem returns false for null and non-object values without throwing', () => {
  assert.equal(validateBrainDumpItem(null), false);
  assert.equal(validateBrainDumpItem(undefined), false);
  assert.equal(validateBrainDumpItem(42), false);
  assert.equal(validateBrainDumpItem('bd-1'), false);
  assert.equal(validateBrainDumpItem([]), false);
});
