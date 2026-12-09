'use strict';

// REJECT votes that must not count (src/review-vote-discount.js) and classifyVote's use of it (src/review-task.js).
// The vote texts are the real ones from the 2026-12-09 review rounds of the pipeline-ops sweep FF-1 hand carry.
// Run: node --test src/review-vote-discount.test.js

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();

const test = require('node:test');
const assert = require('node:assert/strict');
const { discountReason, withdrawn, claimedNames, declaredBeforeUse } = require('./review-vote-discount.js');
const { classifyVote } = require('./review-task.js');

// The test the reviewers misread: the name is declared on the line before its use.
const DIFF_DECLARED = [
  '+++ b/src/dedupe-gate.test.js',
  "+  g.recordFiled({ ...finding(), fingerprint: first.fingerprint, taskId: 'adhoc-fix-1' }, env);",
  "+  const secondSighting = finding({ by: 'session-abc', where: 'src/overseer-grill.js:240' });",
  '+  const again = g.gate(secondSighting, env);',
  "+  assert.equal(again.action, 'sighted');",
].join('\n');
// A real bug: used above its declaration (temporal dead zone).
const DIFF_TDZ = ['+  const again = g.gate(secondSighting, env);', '+  const secondSighting = finding({});'].join('\n');
// A real bug: never declared.
const DIFF_MISSING = ['+  const again = g.gate(secondSighting, env);'].join('\n');

const VOTE_UNDECLARED = '{"verdict":"REJECT","reasoning":"src/dedupe-gate.test.js line 53 contains an undefined variable reference (`secondSighting`) in the test -- the variable is never declared before it is used, which would cause a ReferenceError"}';
const VOTE_BEFORE = '{"verdict":"REJECT","reasoning":"src/dedupe-gate.test.js line 63 uses `secondSighting` (declared on line 64) before it is defined, so the test would throw a ReferenceError at runtime"}';
const VOTE_AGAIN = '{"verdict":"REJECT","reasoning":"The test file contains a reference to an undefined variable \'again\' on line 57, which would cause a runtime ReferenceError"}';
const VOTE_WITHDRAWN = '{"verdict":"REJECT","reasoning":"line 49 declares `const secondSighting = ...` and line 50 uses g.gate(secondSighting, env) -- wait, let me re-read. Actually looking more carefully: line 49 declares it and line 50 uses it. That\'s fine. But wait -- the test description says ..."}';
const VOTE_OTHER = '{"verdict":"REJECT","reasoning":"The diff changes the ledger file format without a migration, so existing rows would no longer parse."}';

test('a vote that retracts its own objection is withdrawn, whatever the diff says', () => {
  assert.equal(withdrawn(VOTE_WITHDRAWN), true);
  assert.match(discountReason(VOTE_WITHDRAWN, ''), /^withdrawn/);
  assert.equal(withdrawn(VOTE_OTHER), false);
});

test('the names a vote calls undefined are read from the usual phrasings', () => {
  assert.deepEqual(claimedNames(VOTE_UNDECLARED), ['secondSighting']);
  assert.deepEqual(claimedNames(VOTE_BEFORE), ['secondSighting']);
  assert.deepEqual(claimedNames(VOTE_AGAIN), ['again']);
  assert.deepEqual(claimedNames(VOTE_OTHER), []);
});

test('a false undeclared-name claim is discounted when the diff declares the name before its first use', () => {
  assert.equal(declaredBeforeUse('secondSighting', DIFF_DECLARED), true);
  assert.equal(declaredBeforeUse('again', DIFF_DECLARED), true);
  assert.match(discountReason(VOTE_UNDECLARED, DIFF_DECLARED), /^undeclared-claim: secondSighting/);
  assert.match(discountReason(VOTE_BEFORE, DIFF_DECLARED), /^undeclared-claim/);
  assert.match(discountReason(VOTE_AGAIN, DIFF_DECLARED), /^undeclared-claim: again/);
});

test('a real undefined name or a use above the declaration keeps the REJECT', () => {
  assert.equal(declaredBeforeUse('secondSighting', DIFF_TDZ), false);
  assert.equal(discountReason(VOTE_BEFORE, DIFF_TDZ), null);
  assert.equal(declaredBeforeUse('secondSighting', DIFF_MISSING), false);
  assert.equal(discountReason(VOTE_UNDECLARED, DIFF_MISSING), null);
  assert.equal(discountReason(VOTE_UNDECLARED, ''), null, 'no diff to check against: the vote counts');
  assert.equal(discountReason(VOTE_OTHER, DIFF_DECLARED), null, 'a reason that is not a name claim is never discounted');
});

test('a function parameter or an arrow parameter counts as a declaration; a removed line does not', () => {
  assert.equal(declaredBeforeUse('taskId', '+function gateTwice(env, taskId) {\n+  return taskId;'), true);
  assert.equal(declaredBeforeUse('row', '+const f = (row) => row.key;'), true);
  assert.equal(declaredBeforeUse('x', '-const x = 1;\n+use(x);'), false);
});

test('classifyVote does not count a discounted REJECT and records why; APPROVE and other REJECTs are unchanged', () => {
  const discounted = [];
  const c = classifyVote(['APPROVE', 'REJECT'], 20, { diffText: DIFF_DECLARED, discounted });
  assert.equal(c(VOTE_UNDECLARED), null);
  assert.equal(c(VOTE_WITHDRAWN), null);
  assert.equal(c(VOTE_OTHER), 'REJECT');
  assert.equal(c('{"verdict":"APPROVE","reasoning":"the change does what the task asks and its tests pass"}'), 'APPROVE');
  assert.equal(discounted.length, 2);
  assert.match(discounted[0], /undeclared-claim/);
  assert.match(discounted[1], /withdrawn/);
  assert.equal(classifyVote(['APPROVE', 'REJECT'], 20)(VOTE_UNDECLARED), 'REJECT', 'without a diff the old behaviour holds');
});

test('runVoteAndDecide hands the diff to the classifier and names the votes it did not count in the vote summary', async () => {
  const { runVoteAndDecide } = require('./review-vote-decision.js');
  const task = { id: 'vd-2', domain: 'default', source: 'trouble_log', title: 't', planResponse: 'p', rawDiff: DIFF_DECLARED, history: [], promptContext: {} };
  const responses = [VOTE_UNDECLARED, VOTE_WITHDRAWN, '{"verdict":"APPROVE","reasoning":"the change does what the task asks and its tests pass"}'];
  const res = await runVoteAndDecide({
    task, factCheck: {}, groundingText: '', factCheckVerdict: 'clean', instancesDir: '/i',
    recordModelOutcome: () => {}, waitForLocalAvailability: async () => {}, buildVerdictPrompt: () => 'P', classifyVote,
    decideInconclusiveOutcome: () => ({ passThrough: false }),
    // the fake majority vote classifies every response with the classifier it was handed, as the real one does
    resolvedMajorityVote: async (opts) => {
      const votes = responses.map((r) => ({ verdict: opts.classify(r), response: r }));
      const real = votes.filter((v) => v.verdict);
      return { votes, realVoteCount: real.length, requestedVotes: 3, confident: false, verdict: null, voteErrors: [] };
    },
  });
  assert.equal(res.verdict, 'blocked');
  assert.match(res.blockedReason, /votes: 1\/3 real, 2 REJECT vote\(s\) not counted \(undeclared-claim: secondSighting declared in the diff before use; withdrawn/);
});
