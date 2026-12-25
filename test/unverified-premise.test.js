const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseUnverifiedPremise } = require('../src/unverified-premise.js');

test('UNVERIFIED: none gives state none', () => {
  assert.deepEqual(parseUnverifiedPremise('UNVERIFIED: none'), { state: 'none', premise: null });
});

test('mixed-case padded none still gives state none', () => {
  assert.deepEqual(
    parseUnverifiedPremise('  UNVERIFIED:   None  '),
    { state: 'none', premise: null },
  );
});

test('a premise line gives state reported with the trimmed premise', () => {
  const text = 'VERDICT: pass\nUNVERIFIED:   the cache is never invalidated   \nNOTES: ok';
  assert.deepEqual(parseUnverifiedPremise(text), {
    state: 'reported',
    premise: 'the cache is never invalidated',
  });
});

test('text with no UNVERIFIED line gives state unreported', () => {
  assert.deepEqual(parseUnverifiedPremise('VERDICT: pass\nNOTES: ok'), {
    state: 'unreported',
    premise: null,
  });
});
