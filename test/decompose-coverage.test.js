'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { numberedCriteria, missingCriterionGaps } = require('../src/decompose-coverage-check.js');

const TASK = [
  'Add the login flow.',
  'Acceptance:',
  '1. Login returns a token.',
  '2. Logout clears the session.',
  '3. Expired tokens are refused.',
].join('\n');

test('numberedCriteria returns the numbered criteria in order', () => {
  assert.deepEqual(numberedCriteria(TASK), [
    'Login returns a token.',
    'Logout clears the session.',
    'Expired tokens are refused.',
  ]);
});

test('numberedCriteria returns [] for empty or non-string input', () => {
  assert.deepEqual(numberedCriteria(''), []);
  assert.deepEqual(numberedCriteria(null), []);
});

test('a plan leaving criterion 2 unnamed yields one gap naming criterion 2', () => {
  const pieces = [{ rawText: 'Login returns a token. Expired tokens are refused.', files: [] }];
  const gaps = missingCriterionGaps(TASK, pieces);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0], /criterion 2/);
});

test('a plan naming every criterion yields no gaps', () => {
  const pieces = [{
    rawText: 'Login returns a token. Logout clears the session. Expired tokens are refused.',
    files: [],
  }];
  assert.deepEqual(missingCriterionGaps(TASK, pieces), []);
});

// Case 2 ("no piece changes code" through the decompose structure gate) needs
// checkPieceCoverage, which is defined by subtask 2 in src/decompose-structure-check.js.
// It is not on main yet, so this case is skipped here rather than faked.
test('a plan whose pieces change no code yields the "no piece changes code" gap', {
  skip: 'checkPieceCoverage lives in src/decompose-structure-check.js (subtask 2); not on main yet',
}, () => {
  const { checkPieceCoverage } = require('../src/decompose-structure-check.js');
  const gaps = checkPieceCoverage(TASK, [{ rawText: 'Discuss the login plan.', files: [] }]);
  assert.ok(gaps.includes('no piece changes code'));
});
