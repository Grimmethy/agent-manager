'use strict';
// The needs-work branch of scripts/review-runner.sh records the review's own reason as the
// record's blockedReason (reasons[0], else blockedReason, else a 'the review gave no reason'
// note). It must never claim the draft is empty unless the review said so. This test runs the
// real review_reason= line out of the script under bash, fed a canned review result.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'review-runner.sh');
const reasonLine = fs
  .readFileSync(script, 'utf8')
  .split('\n')
  .find((line) => line.trimStart().startsWith('review_reason="$('));

function recordedReason(reviewResult) {
  assert.ok(reasonLine, 'review_reason= line not found in scripts/review-runner.sh');
  const out = execFileSync('bash', ['-c', `review_result="$REVIEW_RESULT"\n${reasonLine.trim()}\nprintf '%s' "$review_reason"`], {
    env: { ...process.env, REVIEW_RESULT: reviewResult },
    encoding: 'utf8',
  });
  return out;
}

test('needs-work with only blockedReason records that blockedReason text', () => {
  const result = JSON.stringify({ succeeded: true, verdict: 'needs-work', blockedReason: 'Principle review: P-4 a new error path has no test' });
  assert.equal(recordedReason(result), 'Principle review: P-4 a new error path has no test');
});

test('needs-work with reasons[0] records reasons[0] as before', () => {
  const result = JSON.stringify({ succeeded: true, verdict: 'needs-work', reasons: ['reason from reasons array'] });
  assert.equal(recordedReason(result), 'reason from reasons array');
});

test('needs-work with neither reasons nor blockedReason records the no-reason note', () => {
  const result = JSON.stringify({ succeeded: true, verdict: 'needs-work' });
  assert.equal(recordedReason(result), 'the review gave no reason');
});

test('the real empty-draft refusal (reasons shape from review-task.js) still reads as today', () => {
  const result = JSON.stringify({ succeeded: true, verdict: 'needs-work', reasons: ['the draft is empty: no code and no diff'] });
  assert.equal(recordedReason(result), 'the draft is empty: no code and no diff');
});

test('an unparseable review result records the no-reason note, not the empty-draft claim', () => {
  assert.equal(recordedReason('not json at all'), 'the review gave no reason');
});
