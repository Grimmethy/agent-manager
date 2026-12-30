'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { linkPiece, stepNote } = require('./split-chain.js');
const { inertExemptionPhrase } = require('./review-advisory-checks.js');

const WORDS = /keeps its arguments and behaviour until the step that changes its callers\./;
const link = (step, steps, prevId, text = 'Do it.\nFiles: a.js') => {
  const record = { promptContext: { rawText: text } };
  linkPiece(record, { nested: false, step, steps, prevId });
  return record.promptContext.rawText;
};

test('the first step is told to keep arguments and behaviour, without gaining the review exemption', () => {
  const first = link(1, 3, null);
  assert.match(first, /This is the first step in a chain of 3\./);
  assert.match(first, WORDS);
  assert.ok(first.endsWith('\nFiles: a.js'), 'Files stays last');
  assert.equal(inertExemptionPhrase({ promptContext: { rawText: first } }), null);
  assert.ok(!/Step \d+ of \d+/.test(first), 'no reader of Step N of M picks it up');
  assert.ok(!/of a chain/i.test(first));
  assert.match(stepNote(2, 3), WORDS);
  assert.match(link(2, 3, 'adhoc-a'), /Step 2 of 3 of a chain\./);
  assert.equal(link(2, 3, null), 'Do it.\nFiles: a.js', 'a later step that waits on nothing is left alone');
  assert.equal(link(1, 1, null), 'Do it.\nFiles: a.js', 'one step is not a chain');
});
