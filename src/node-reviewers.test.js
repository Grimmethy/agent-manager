const test = require('node:test');
const assert = require('node:assert/strict');
const { nodeReview } = require('./node-reviewers');

// Scripted stand-in for claude-client's call(): one outcome per invocation.
// An Error outcome is thrown; a string is returned as the model response.
function scriptedCall(outcomes) {
  let i = 0;
  const fn = async () => {
    const o = outcomes[i++];
    fn.calls++;
    if (o instanceof Error) throw o;
    return { response: o, degenerate: false };
  };
  fn.calls = 0;
  return fn;
}

const classify = (text) => (text === 'YES' || text === 'NO' ? text : null);

test('2-of-3: YES, NO, YES reaches YES on the third vote', async () => {
  const callFn = scriptedCall(['YES', 'NO', 'YES']);
  const r = await nodeReview({ prompt: 'p', classify, callFn });
  assert.equal(r.verdict, 'YES');
  assert.equal(r.confident, true);
  assert.equal(r.realVoteCount, 3);
  assert.equal(callFn.calls, 3);
});

test('2-of-3: YES, YES stops early after two votes', async () => {
  const callFn = scriptedCall(['YES', 'YES', 'NO']);
  const r = await nodeReview({ prompt: 'p', classify, callFn });
  assert.equal(r.verdict, 'YES');
  assert.equal(r.confident, true);
  assert.equal(callFn.calls, 2);
});

test('no 2-of-3 agreement: YES, NO, unclassifiable is inconclusive', async () => {
  const callFn = scriptedCall(['YES', 'NO', 'MAYBE']);
  const r = await nodeReview({ prompt: 'p', classify, callFn });
  assert.equal(r.verdict, null);
  assert.equal(r.confident, false);
  assert.equal(r.realVoteCount, 2);
  assert.equal(callFn.calls, 3);
});

test('one vote hard-fails: the other two still decide YES', async () => {
  const callFn = scriptedCall([new Error('timeout 1'), 'YES', 'YES']);
  const r = await nodeReview({ prompt: 'p', classify, callFn });
  assert.equal(r.verdict, 'YES');
  assert.equal(r.confident, true);
  assert.equal(r.voteErrors.length, 1);
});

test('all three votes hard-fail: the real majorityVote rethrows the last error', async () => {
  const callFn = scriptedCall([new Error('timeout 1'), new Error('timeout 2'), new Error('timeout 3')]);
  await assert.rejects(nodeReview({ prompt: 'p', classify, callFn }), /timeout 3/);
  assert.equal(callFn.calls, 3);
});

test('missing classify is rejected before any vote', async () => {
  await assert.rejects(nodeReview({ prompt: 'p' }), /classify is required/);
});
