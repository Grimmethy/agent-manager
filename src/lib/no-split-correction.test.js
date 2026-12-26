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

test('rawText with a line asking to build it whole, and no correction, forbids the split', () => {
  assert.equal(noSplitReason({ promptContext: { rawText: 'Fix the parser.\nBUILD IT WHOLE, do not split' } }), 'the request text asks to build the task whole');
});

test('rawText with no directive does not forbid the split', () => {
  assert.equal(noSplitReason({ promptContext: { rawText: 'Split it into a schema piece and an endpoint piece.' } }), null);
});

test('build the whole mid-sentence in a bug description does not forbid the split', () => {
  assert.equal(noSplitReason({ promptContext: { rawText: 'Bug: the size check blocks people who build the whole task in one pass.' } }), null);
});

test('an apply-commit directive at the start of a rawText line forbids the split', () => {
  assert.equal(noSplitReason({ promptContext: { rawText: 'Context here\napply commit 1ab3baf95de8 and run the tests.' } }), 'the request text names a commit to apply');
});

test('missing, non-string or blank rawText returns null', () => {
  assert.equal(noSplitReason({ promptContext: null }), null);
  assert.equal(noSplitReason({ promptContext: { rawText: 42 } }), null);
  assert.equal(noSplitReason({ promptContext: { rawText: '   ' } }), null);
});

test('no correction, empty or non-object task returns null', () => {
  assert.equal(noSplitReason({}), null);
  assert.equal(noSplitReason(null), null);
  assert.equal(noSplitReason(undefined), null);
  assert.equal(noSplitReason(withCorrection('   ')), null);
});
