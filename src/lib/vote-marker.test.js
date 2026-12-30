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

const local = require('../local-client.js');
const json = (verdict, reasoning) => JSON.stringify({ verdict, reasoning });

test('words that deny the yes are never the yes', () => {
  for (const t of ['I cannot approve this draft.', 'Do not approve. The test is missing.', 'I would approve, but it fails, so REJECT.']) {
    assert.notStrictEqual(pickVerdict(t, REVIEW), 'APPROVE', t);
  }
  assert.strictEqual(pickVerdict('I cannot confirm this; my answer is DENY.', PREMISE), 'DENY');
  assert.strictEqual(pickVerdict('Verdict: I cannot confirm, so DENY.', PREMISE), 'DENY');
  assert.strictEqual(pickVerdict('CONFIRM: yes.\nDENY: no.', PREMISE), null);
});

test('a yes buried in a sentence is not a yes, a no still is', () => {
  for (const t of ['I decline to approve this draft.', "I don't think we should approve this.", 'Should I approve? No.', 'This is not good enough to approve.', 'Approved, but the test is missing, so I cannot approve.']) {
    assert.strictEqual(pickVerdict(t, REVIEW), null, t);
  }
  assert.strictEqual(pickVerdict('This draft earns a reject.', REVIEW), 'REJECT');
  assert.strictEqual(pickVerdict('**Verdict:** APPROVE', REVIEW), 'APPROVE');
  assert.strictEqual(pickVerdict('The draft covers every requirement.\n\n**VERDICT: APPROVE**\n\nIt has tests.', REVIEW), 'APPROVE');
});

test('a JSON reply answers in its verdict field, and other words there are no vote', () => {
  assert.strictEqual(pickVerdict(json('DENY', 'cannot confirm'), PREMISE), 'DENY');
  assert.strictEqual(pickVerdict(json('REJECT', 'I cannot confirm this'), PREMISE), null);
  assert.strictEqual(pickVerdict('{"reasoning":"do not approve","verdict":"REJECT"}', REVIEW), 'REJECT');
});

test('a correct yes is still counted', () => {
  for (const t of ['CONFIRM: real and not a duplicate, nothing to deny.', json('CONFIRM', 'it is real'), 'Confirmed. It is real work.']) {
    assert.strictEqual(pickVerdict(t, PREMISE), 'CONFIRM', t);
  }
});

test('the local vote asks the model for the words its classifier reads', async () => {
  const asked = [];
  local.setCallStubForTest(async (req) => { asked.push(req.format.properties.verdict.enum); return { response: json('DENY', 'it is real work to do') }; });
  try {
    const out = await local.majorityVote({ prompt: 'p', classify: classifyVote(PREMISE, 15), n: 1, minAgreeing: 1 });
    assert.strictEqual(out.verdict, 'DENY');
    await local.majorityVote({ prompt: 'p', classify: review.classifyVote(REVIEW, 20), n: 1, minAgreeing: 1 });
  } finally { local.clearCallStubForTest(); }
  assert.deepStrictEqual(asked, [PREMISE, REVIEW]);
});
