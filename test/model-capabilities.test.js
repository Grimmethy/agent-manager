'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveModelCapabilities } = require('../src/model-capabilities.js');

test('capabilities shape wins when both shapes are present', () => {
  const out = resolveModelCapabilities({
    capabilities: { reasoning: true, input: ['text', 'image'] },
    modalities: { reasoning: false, input: ['text'] },
  });
  assert.equal(out.reasoning, true);
  assert.deepEqual(out.inputModalities, ['text', 'image']);
});

test('legacy modalities shape is used when only it is present', () => {
  const out = resolveModelCapabilities({ modalities: { reasoning: true, input: ['text'] } });
  assert.equal(out.reasoning, true);
  assert.deepEqual(out.inputModalities, ['text']);
});

test('a record with neither shape yields null, not false', () => {
  const out = resolveModelCapabilities({ contextLength: 4096 });
  assert.equal(out.reasoning, null);
  assert.equal(out.inputModalities, null);
});

test('contextLength passes through unchanged', () => {
  assert.equal(resolveModelCapabilities({ contextLength: 8192 }).contextLength, 8192);
  assert.equal(resolveModelCapabilities({ contextLength: '8192' }).contextLength, '8192');
  assert.equal(resolveModelCapabilities({ contextLength: 0 }).contextLength, 0);
});

test('modalities.input alone gives the same inputModalities as capabilities.input alone', () => {
  const list = ['text', 'image'];
  const a = resolveModelCapabilities({ capabilities: { input: list } });
  const b = resolveModelCapabilities({ modalities: { input: list } });
  assert.deepEqual(b.inputModalities, a.inputModalities);
});

test('a stored false is kept, not replaced by the fallback', () => {
  const out = resolveModelCapabilities({ capabilities: { reasoning: false }, modalities: { reasoning: true } });
  assert.equal(out.reasoning, false);
});

test('null, undefined and empty records do not throw and yield null fields', () => {
  for (const rec of [null, undefined, {}]) {
    const out = resolveModelCapabilities(rec);
    assert.equal(out.reasoning, null);
    assert.equal(out.inputModalities, null);
  }
});

test('the input record is not mutated', () => {
  const rec = { capabilities: { reasoning: true, input: ['text'] }, modalities: { input: ['image'] }, contextLength: 1 };
  const copy = JSON.parse(JSON.stringify(rec));
  resolveModelCapabilities(rec);
  assert.deepEqual(rec, copy);
});
