'use strict';
// review-task.js needs a repo root at load time (same two lines as review-task.test.js)
process.env.AGENT_MANAGER_REPO_ROOT = require('os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_REPO_ROOT;
const test = require('node:test');
const assert = require('node:assert');
const cat = require('./review-reject-category.js');
const voteDecision = require('./review-vote-decision.js');
const { VOTE_FORMAT } = require('./local-client.js');

const vote = (verdict, category, reasoning = 'because') => ({ verdict, response: JSON.stringify(category === undefined ? { verdict, reasoning } : { verdict, reasoning, category }) });
const ctxFor = (votes, over = {}) => {
  const task = { id: 'rc-1', domain: 'default', source: 'trouble_log', title: 't', planResponse: 'p', abCallId: 'call-rc', history: [], promptContext: {} };
  const seen = [];
  return { seen, task, ctx: {
    task, factCheck: null, groundingText: '', factCheckVerdict: 'flagged', instancesDir: '/nonexistent', repoRootForCheck: null,
    resolvedMajorityVote: async (args) => { seen.push(args); return { confident: true, verdict: 'REJECT', votes, realVoteCount: votes.length, requestedVotes: 3, voteErrors: [] }; },
    recordModelOutcome: () => {}, waitForLocalAvailability: async () => {}, buildVerdictPrompt: () => 'prompt',
    classifyVote: () => () => null, decideInconclusiveOutcome: () => ({ passThrough: false }), ...over } };
};

test('the closed list has the six kinds and other, and the review schema requires the category', () => {
  assert.deepEqual(cat.NAMES, ['criterion-not-checked', 'claim-contradicts-output', 'code-defect', 'beyond-the-item', 'plan-gap', 'diff-did-not-apply', 'other']);
  assert.deepEqual(cat.REVIEW_VOTE_FORMAT.required, ['verdict', 'reasoning', 'category']);
  assert.deepEqual(cat.REVIEW_VOTE_FORMAT.properties.category.enum, cat.NAMES);
});

test('the shared vote schema is unchanged for every other caller', () => {
  assert.deepEqual(VOTE_FORMAT.required, ['verdict', 'reasoning']);
  assert.equal(VOTE_FORMAT.properties.category, undefined);
});

test('the prompt lines name every category with its meaning', () => {
  const text = cat.promptLines().join('\n');
  for (const n of cat.NAMES) assert.ok(text.includes(n), n);
});

test('promptLines with no argument offers every word; with a word list it offers only those', () => {
  const all = cat.promptLines().join('\n');
  for (const n of cat.NAMES) assert.ok(all.includes(`  ${n}: `), n);
  const split = cat.promptLines(['plan-gap', 'beyond-the-item', 'other']);
  assert.equal(split.filter((l) => /^  [a-z-]+: /.test(l)).length, 3);
  assert.ok(split.some((l) => l.startsWith('  plan-gap: ')));
  assert.ok(!split.some((l) => l.startsWith('  code-defect: ')));
});

test('a reply is read for its category: known, unknown, missing, not JSON', () => {
  assert.deepEqual(cat.categoryOfResponse(JSON.stringify({ category: 'code-defect' })), { given: true, category: 'code-defect' });
  assert.deepEqual(cat.categoryOfResponse(JSON.stringify({ category: 'Code-Defect ' })), { given: true, category: 'code-defect' });
  assert.deepEqual(cat.categoryOfResponse(JSON.stringify({ category: 'made-up' })), { given: true, category: 'other' });
  assert.deepEqual(cat.categoryOfResponse(JSON.stringify({ category: 7 })), { given: true, category: 'other' });
  assert.deepEqual(cat.categoryOfResponse(JSON.stringify({ verdict: 'REJECT' })), { given: false, category: 'other' });
  assert.deepEqual(cat.categoryOfResponse('REJECT: x'), { given: false, category: 'other' });
});

test('the majority category wins and a tie takes the first vote', () => {
  assert.equal(cat.categoryOfVotes([vote('REJECT', 'plan-gap'), vote('REJECT', 'code-defect'), vote('REJECT', 'plan-gap')]), 'plan-gap');
  assert.equal(cat.categoryOfVotes([vote('REJECT', 'code-defect'), vote('REJECT', 'plan-gap'), vote('APPROVE', 'other')]), 'code-defect');
  assert.equal(cat.categoryOfVotes([vote('APPROVE', 'plan-gap'), vote('REJECT', 'beyond-the-item'), vote('REJECT', 'code-defect')]), 'beyond-the-item');
});

test('an APPROVE vote never counts, and no category field at all gives no category', () => {
  assert.equal(cat.categoryOfVotes([vote('APPROVE', 'plan-gap'), vote('APPROVE', 'plan-gap'), vote('REJECT', 'code-defect')]), 'code-defect');
  assert.equal(cat.categoryOfVotes([vote('REJECT'), vote('REJECT'), vote('APPROVE')]), '');
  assert.equal(cat.categoryOfVotes(null), '');
});

test('a missing or unknown category in one vote counts as other', () => {
  assert.equal(cat.categoryOfVotes([vote('REJECT'), vote('REJECT', 'other'), vote('REJECT', 'code-defect')]), 'other');
  assert.equal(cat.categoryOfVotes([vote('REJECT', 'nope'), vote('REJECT', 'code-defect'), vote('REJECT', 'code-defect')]), 'code-defect');
});

test('tagReason puts the category in front, and leaves the text alone without one', () => {
  assert.equal(cat.tagReason('the claim is stale', 'code-defect'), 'REJECT [category: code-defect] the claim is stale');
  assert.equal(cat.tagReason('REJECT (votes: 2/3 real)', 'plan-gap'), 'REJECT [category: plan-gap] (votes: 2/3 real)');
  assert.equal(cat.tagReason('the claim is stale', ''), 'the claim is stale');
});

test('a blocked review writes the category to the reason, the outcome and the history event', async () => {
  const votes = [vote('REJECT', 'plan-gap', 'no sub-task covers it'), vote('REJECT', 'plan-gap', 'same gap, other words'), vote('APPROVE', 'other', 'fine')];
  const { ctx, task, seen } = ctxFor(votes);
  const outcomes = []; ctx.recordModelOutcome = (o) => outcomes.push(o);
  const r = await voteDecision.runVoteAndDecide(ctx);
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.blockedReason, 'REJECT [category: plan-gap] no sub-task covers it; same gap, other words');
  assert.equal(outcomes[0].outcomeReason, r.blockedReason);
  assert.equal(task.history[task.history.length - 1].detail, r.blockedReason);
  assert.equal(seen[0].format, cat.REVIEW_VOTE_FORMAT);
});

test('the verdict and the counts are the same with and without categories', async () => {
  const plain = ctxFor([vote('REJECT'), vote('REJECT'), vote('APPROVE')]);
  const tagged = ctxFor([vote('REJECT', 'code-defect'), vote('REJECT', 'code-defect'), vote('APPROVE', 'other')]);
  const a = await voteDecision.runVoteAndDecide(plain.ctx);
  const b = await voteDecision.runVoteAndDecide(tagged.ctx);
  assert.equal(a.verdict, b.verdict);
  assert.equal(a.blockedReason, 'because');
  assert.equal(b.blockedReason, 'REJECT [category: code-defect] because');
});

test('an approved review writes no category', async () => {
  const votes = [vote('APPROVE', 'other'), vote('APPROVE', 'other'), vote('REJECT', 'code-defect')];
  const { ctx, task } = ctxFor(votes, { resolvedMajorityVote: async () => ({ confident: true, verdict: 'APPROVE', votes, realVoteCount: 3, requestedVotes: 3, voteErrors: [] }) });
  const r = await voteDecision.runVoteAndDecide(ctx);
  assert.equal(r.verdict, 'approved');
  assert.ok(!/\[category:/.test(task.localVerdict + task.history.map((h) => h.detail).join(' ')));
});

test('the review prompt asks for the category after the two answer forms, with every kind named', () => {
  const { buildVerdictPrompt } = require('./review-task.js');
  const text = buildVerdictPrompt({ id: 't1', domain: 'default', source: 'trouble_log', title: 'Fix the thing', planResponse: '1. Add a guard in foo.js.', implementResponse: '{"mode":"edit","file":"foo.js","find":"a","replace":"b"}' }, { flags: [] }, '');
  const at = text.indexOf('When you REJECT, also answer "category"');
  assert.ok(at > text.indexOf('REJECT: <one-sentence reason'), 'after the REJECT form');
  for (const n of cat.NAMES) assert.ok(text.includes(`  ${n}: `), n);
  assert.ok(text.includes('(an APPROVE answers "other")'));
});
