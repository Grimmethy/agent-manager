'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { numberedCriteria, missingCriterionGaps } = require('../src/decompose-coverage-check.js');

const TASK = [
  'Add the widget importer.',
  'Acceptance:',
  '1. imports the feed',
  '2. rejects bad rows',
  '3. reports a count',
].join('\n');

test('numberedCriteria returns the numbered item texts in order', () => {
  assert.deepEqual(numberedCriteria(TASK), ['imports the feed', 'rejects bad rows', 'reports a count']);
});

test('numberedCriteria returns [] for empty or non-string input', () => {
  assert.deepEqual(numberedCriteria(''), []);
  assert.deepEqual(numberedCriteria(null), []);
});

test('a plan leaving criterion 2 unnamed yields a gap naming criterion 2', () => {
  const pieces = [{ rawText: 'Imports the feed. Reports a count.', files: [] }];
  const gaps = missingCriterionGaps(TASK, pieces);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0], /criterion 2/);
});

test('a plan naming every criterion yields no gaps', () => {
  const pieces = [{ rawText: 'Imports the feed, rejects bad rows and reports a count.', files: [] }];
  assert.deepEqual(missingCriterionGaps(TASK, pieces), []);
});
