'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { decideInconclusiveOutcome } = require('./review-task.js');

test('zero real votes on an adhoc source is never a pass-through', () => {
  const d = decideInconclusiveOutcome('adhoc', { verdict: null, confident: false, realVoteCount: 0, requestedVotes: 3 });
  assert.equal(d.passThrough, false);
  assert.ok(String(d.reason).includes('review votes inconclusive (0/3 real)'));
});

test('one real vote on an adhoc source keeps the unchanged pass-through', () => {
  const d = decideInconclusiveOutcome('adhoc', { verdict: null, confident: false, realVoteCount: 1, requestedVotes: 3 });
  assert.equal(d.passThrough, true);
  assert.equal(d.outcome, 'pass-with-caveat');
});
