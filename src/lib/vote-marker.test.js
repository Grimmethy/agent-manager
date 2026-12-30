const test = require('node:test');
const assert = require('node:assert');
const { pickVerdict } = require('./vote-marker.js');
const { classifyVote } = require('../auto-confirm-review.js');
const review = require('../review-task.js');

const PREMISE = ['CONFIRM', 'DENY'];
const REVIEW = ['APPROVE', 'REJECT'];

test('a DENY that mentions confirming is a DENY, in both readers', () => {
  const text = 'DENY: the task is legitimate, I cannot confirm the claim of the drafter.';
  assert.strictEqual(classifyVote(PREMISE, 15)(text), 'DENY');
  assert.strictEqual(review.classifyVote(PREMISE, 15)(text), 'DENY');
});

test('a REJECT that mentions approving is a REJECT', () => {
  assert.strictEqual(review.classifyVote(REVIEW, 20)('REJECT: line two is not met, so I cannot approve this draft.'), 'REJECT');
});

test('the line that opens with a verdict decides over words before it', () => {
  assert.strictEqual(pickVerdict('I would like to approve this.\n**REJECT:** the test is missing.', REVIEW), 'REJECT');
  assert.strictEqual(pickVerdict('Nothing to reject here.\nAPPROVE: it does what was asked.', REVIEW), 'APPROVE');
});

test('with no such line the first verdict word counts, and none gives null', () => {
  assert.strictEqual(pickVerdict('I reject it; do not approve.', REVIEW), 'REJECT');
  assert.strictEqual(pickVerdict('Approved, it is complete.', REVIEW), 'APPROVE');
  assert.strictEqual(pickVerdict('I disapprove.', REVIEW), null);
});
