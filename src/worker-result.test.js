// Tests for src/worker-result.js -- per-unit error isolation around dynamic
// components (anomalyco-opencode-187). Covers:
//   1. ok() creates a success result with all fields
//   2. fail() wraps an Error object and a string
//   3. isSuccess/isFailure type guards work correctly
//   4. majorityVote handles a throwing voter without crashing and records the failure
//
// Run: node src/worker-result.test.js

const assert = require('node:assert/strict');
const test = require('node:test');

const { ok, fail, isSuccess, isFailure } = require('./worker-result.js');

test('ok() creates a success result with all fields', () => {
  const result = ok('task-123', 'drafting', { draft: 'content' });
  assert.equal(result.status, 'ok');
  assert.equal(result.itemId, 'task-123');
  assert.equal(result.lane, 'drafting');
  assert.deepEqual(result.data, { draft: 'content' });
  assert.equal(result.error, undefined);
  assert.ok(isSuccess(result));
  assert.ok(!isFailure(result));
});

test('fail() wraps an Error object', () => {
  const err = new Error('boom');
  const result = fail('task-456', 'review', err);
  assert.equal(result.status, 'error');
  assert.equal(result.itemId, 'task-456');
  assert.equal(result.lane, 'review');
  assert.equal(result.error, 'boom');
  assert.ok(isFailure(result));
  assert.ok(!isSuccess(result));
});

test('fail() wraps a string into a message', () => {
  const result = fail('task-789', 'apply', 'something went wrong');
  assert.equal(result.status, 'error');
  assert.equal(result.itemId, 'task-789');
  assert.equal(result.lane, 'apply');
  assert.equal(result.error, 'something went wrong');
  assert.ok(isFailure(result));
});

test('isSuccess() returns false for error results', () => {
  assert.ok(!isSuccess(fail('x', 'y', 'err')));
  assert.ok(!isSuccess({ status: 'error', itemId: 'x', lane: 'y', error: 'e' }));
});

test('isFailure() returns false for ok results', () => {
  assert.ok(!isFailure(ok('x', 'y', null)));
  assert.ok(!isFailure({ status: 'ok', itemId: 'x', lane: 'y', data: null }));
});

test('majorityVote handles a throwing voter without crashing and records the failure', async () => {
  // Inline a minimal majorityVote-like gate that uses worker-result.js to
  // isolate per-voter failures. Mirrors the shape in src/local-client.js and
  // src/claude-client.js.
  async function majorityVote({ classify, n = 3, minAgreeing = 2, voters }) {
    const votes = [];
    const voteErrors = [];
    const failedVotes = [];
    for (let i = 0; i < n; i++) {
      let result;
      try {
        result = await voters[i]();
      } catch (e) {
        voteErrors.push(e.message);
        failedVotes.push(fail(`vote-${i + 1}`, 'review', e));
        continue;
      }
      const verdict = classify(result);
      if (verdict) votes.push({ verdict, response: result });
    }
    if (voteErrors.length === n) {
      throw new Error(voteErrors[voteErrors.length - 1]);
    }
    const tally = {};
    for (const v of votes) tally[v.verdict] = (tally[v.verdict] || 0) + 1;
    let winner = null;
    let winnerCount = 0;
    for (const [verdict, count] of Object.entries(tally)) {
      if (count > winnerCount) { winner = verdict; winnerCount = count; }
    }
    return {
      verdict: winnerCount >= minAgreeing ? winner : null,
      confident: winnerCount >= minAgreeing,
      votes,
      realVoteCount: votes.length,
      requestedVotes: n,
      voteErrors,
      failedVotes,
    };
  }

  // Case 1: one voter throws, two succeed -- gate completes and records failure
  const voters1 = [
    () => 'APPROVE',
    () => { throw new Error('network timeout'); },
    () => 'APPROVE',
  ];
  const r1 = await majorityVote({
    classify: (v) => v,
    n: 3,
    minAgreeing: 2,
    voters: voters1,
  });
  assert.equal(r1.verdict, 'APPROVE');
  assert.equal(r1.confident, true);
  assert.equal(r1.realVoteCount, 2);
  assert.equal(r1.requestedVotes, 3);
  assert.equal(r1.voteErrors.length, 1);
  assert.equal(r1.voteErrors[0], 'network timeout');
  assert.equal(r1.failedVotes.length, 1);
  assert.ok(isFailure(r1.failedVotes[0]));
  assert.equal(r1.failedVotes[0].error, 'network timeout');

  // Case 2: all voters throw -- gate rethrows the last error
  const voters2 = [
    () => { throw new Error('a'); },
    () => { throw new Error('b'); },
    () => { throw new Error('c'); },
  ];
  await assert.rejects(
    majorityVote({ classify: (v) => v, n: 3, minAgreeing: 2, voters: voters2 }),
    /c/,
  );

  // Case 3: mixed approvals with a failure -- tally accounts for failures as
  // non-approvals (denominator stays at n, not shrunk to realVoteCount)
  const voters3 = [
    () => 'APPROVE',
    () => 'DENY',
    () => { throw new Error('crash'); },
  ];
  const r3 = await majorityVote({
    classify: (v) => v,
    n: 3,
    minAgreeing: 2,
    voters: voters3,
  });
  assert.equal(r3.verdict, null); // no consensus: 1 APPROVE, 1 DENY, 1 failed
  assert.equal(r3.confident, false);
  assert.equal(r3.realVoteCount, 2);
  assert.equal(r3.requestedVotes, 3);
  assert.equal(r3.failedVotes.length, 1);
  // The failure is recorded alongside the two real votes -- the denominator
  // for quorum is still n=3, so 1/3 approvals does NOT reach minAgreeing=2.
  assert.deepEqual(r3.votes.map((v) => v.verdict).sort(), ['APPROVE', 'DENY']);
});
