'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { noSplitReason } = require('./no-split-correction.js');

const withCorrection = (text, at = '2026-12-20T00:00:00Z') => ({
  priorCorrections: [{ text, by: 'a', at }],
});

test('a newest correction naming a commit to apply forbids the split', () => {
  assert.ok(noSplitReason(withCorrection('The work is finished and right: apply commit 1ab3baf95de8 and run the tests.')));
});

test('a newest correction asking to build the task whole forbids the split', () => {
  assert.ok(noSplitReason(withCorrection('This is critical work. Build it whole, do not split it.')));
});

test('a newest correction asking to build the whole task forbids the split', () => {
  assert.ok(noSplitReason(withCorrection('Please build the whole task in one pass.')));
});

test('an ordinary correction still allows a split', () => {
  assert.equal(noSplitReason(withCorrection('Split it into a schema piece and an endpoint piece.')), null);
});

test('a hex string shorter than 7 characters is not a commit reference', () => {
  assert.equal(noSplitReason(withCorrection('apply commit 1ab3ba and run the tests')), null);
});

test('an older commit correction superseded by a newer ordinary one allows a split', () => {
  const task = {
    priorCorrections: [
      { text: 'apply commit 1ab3baf95de8', by: 'a', at: '2026-12-19T00:00:00Z' },
      { text: 'Split it into two pieces.', by: 'a', at: '2026-12-20T00:00:00Z' },
    ],
  };
  assert.equal(noSplitReason(task), null);
});

test('no correction, empty or non-object task returns null', () => {
  assert.equal(noSplitReason({}), null);
  assert.equal(noSplitReason(null), null);
  assert.equal(noSplitReason(undefined), null);
  assert.equal(noSplitReason(withCorrection('   ')), null);
});
