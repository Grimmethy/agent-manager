'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bucketKey, blockerMessage } = require('../src/failure-signature.js');

const CATEGORIES = ['layout-mismatch', 'missing-data-source', 'unresolved-design', 'other'];

test('distinct blockerCategory values give distinct bucketKey values for the same state', () => {
  const keys = CATEGORIES.map((blockerCategory) => bucketKey({ state: 'needs-clarification', blockerCategory }));
  assert.equal(new Set(keys).size, CATEGORIES.length);
});

test('identical inputs give identical bucketKey values', () => {
  const a = bucketKey({ state: 'blocked', blockerCategory: 'layout-mismatch' });
  const b = bucketKey({ state: 'blocked', blockerCategory: 'layout-mismatch' });
  assert.equal(a, b);
});

test('same state with different blockerCategory differs (fails if blockerCategory is dropped from the key)', () => {
  const a = bucketKey({ state: 'blocked', blockerCategory: 'layout-mismatch' });
  const b = bucketKey({ state: 'blocked', blockerCategory: 'other' });
  assert.notEqual(a, b);
});

test('different states with the same category differ', () => {
  const a = bucketKey({ state: 'blocked', blockerCategory: 'other' });
  const b = bucketKey({ state: 'needs-clarification', blockerCategory: 'other' });
  assert.notEqual(a, b);
});

test('each category yields a distinct, specific blocker message without the generic phrase', () => {
  const messages = CATEGORIES.map((c) => blockerMessage(c));
  assert.equal(new Set(messages).size, CATEGORIES.length);
  for (const m of messages) {
    assert.equal(m.includes('take a different approach'), false);
  }
});

test('a supplied conflictingCriterion is named in the message; an absent one does not break it', () => {
  const withCriterion = blockerMessage('layout-mismatch', 'Panel is two columns');
  assert.ok(withCriterion.includes('Panel is two columns'));
  const without = blockerMessage('layout-mismatch');
  assert.ok(without.length > 0);
  assert.equal(without.includes('Conflicting criterion'), false);
});

test('an unknown category falls back to the other message', () => {
  assert.equal(blockerMessage('not-a-category'), blockerMessage('other'));
});
