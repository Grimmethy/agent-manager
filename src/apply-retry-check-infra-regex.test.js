'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isInfraApplyFailure } = require('./apply-retry-check.js');

function applyTask(blockedReason) {
  return { blockedStage: 'apply', blockedReason };
}

test('git pathspec did not-match error is classified as infrastructure', () => {
  const task = applyTask("error: pathspec 'Ideas/foo.md' did not match any file(s) known to git");
  assert.equal(isInfraApplyFailure(task), true);
});

test('ordinary draft-failure string is not classified as infrastructure', () => {
  const task = applyTask('find string not found in src/foo.js');
  assert.equal(isInfraApplyFailure(task), false);
});
