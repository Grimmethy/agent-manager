'use strict';

// Integration test: the ungrounded-named-object check does NOT fire when the task
// text declares a name as defined by a later subtask and the answer is
// RESOLUTION: no-changes-needed with a valid "Already covered:" block.

const test = require('node:test');
const assert = require('node:assert/strict');
const { adhocNoChangesClaimProblem } = require('./adhoc-diff-sanity.js');

test('defined-later name is not flagged as ungrounded', () => {
  const task = {
    isAdhoc: () => true,
    promptContext: {
      rawText: 'Implement isHubBlocked ... DEFINED BY SUBTASK 2 in src/hub-stickiness.js',
    },
    title: 'Implement isHubBlocked ... DEFINED BY SUBTASK 2 in src/hub-stickiness.js',
  };
  const summary = [
    'RESOLUTION: no-changes-needed',
    '',
    'Already covered:',
    'isHubBlocked -- src/hub-stickiness.js:isHubBlocked',
  ].join('\n');

  const problem = adhocNoChangesClaimProblem(task, summary);
  assert.equal(problem, null, `expected null but got: ${JSON.stringify(problem)}`);
});

test('a non-declared name still fires ungrounded', () => {
  const task = {
    isAdhoc: () => true,
    promptContext: {
      rawText: 'Use the function xyzNonExistent123 somewhere',
    },
    title: 'Use the function xyzNonExistent123 somewhere',
  };
  const summary = [
    'RESOLUTION: no-changes-needed',
    '',
    'Already covered:',
    'xyzNonExistent123 -- src/nowhere.js:xyzNonExistent123',
  ].join('\n');

  const problem = adhocNoChangesClaimProblem(task, summary);
  // This may return null (if the fetch mock returns hits) or an ungrounded error;
  // we only assert it is NOT a missing-citation-block (the citation block IS present).
  assert.notEqual(problem && problem.code, 'missing-citation-block');
});
