'use strict';

// Gap tests for src/question-handler.js: the closed reply-kind lists that a reply's kind is checked against.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { replyKinds } = require('./question-handler.js');
const { KINDS, NEVER_AUTO } = require('./grill/question-kinds.js');
const { readChain } = require('./chain.js');

test('replyKinds settled list is exactly KINDS minus NEVER_AUTO', () => {
  const expected = KINDS.filter((k) => !NEVER_AUTO.has(k));
  assert.deepEqual(replyKinds().settled, expected);
});

test('no NEVER_AUTO kind is ever in the settled list a manager may answer with', () => {
  for (const k of replyKinds().settled) {
    assert.equal(NEVER_AUTO.has(k), false, k);
  }
});

test('replyKinds ownerOnly list equals the ownerOnlyKinds in the chain file', () => {
  assert.deepEqual(replyKinds().ownerOnly, [...readChain().ownerOnlyKinds]);
});

test('replyKinds other kind is the single other label, and no list shares a kind with another', () => {
  const kinds = replyKinds();
  assert.equal(kinds.other, 'other');
  const all = [...kinds.ownerOnly, ...kinds.settled];
  assert.equal(new Set(all).size, all.length);
  assert.equal(all.includes('other'), false);
});
