'use strict';
// review-task.js needs a repo root at load time (same two lines as review-reject-category.test.js)
process.env.AGENT_MANAGER_REPO_ROOT = require('os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_REPO_ROOT;
const test = require('node:test');
const assert = require('node:assert');
const { buildVerdictPrompt } = require('./review-task.js');

const ORIGINAL = 'Add a GET /api/widgets endpoint that lists widgets, and a test for it.';
const FORBIDDEN_FOR_SPLIT = ['RESULT ON THE FINISHED DIFF', 'safe to apply as-is', 'claim-contradicts-output', 'criterion-not-checked'];

const base = (over = {}) => ({
  id: 'split-1', domain: 'default', source: 'trouble_log', title: 'Widgets endpoint',
  planResponse: '1. Add the endpoint.\n2. Add a test.',
  implementResponse: '[{"title":"Add endpoint","rawText":"Add GET /api/widgets."},{"title":"Add test","rawText":"Test GET /api/widgets."}]',
  promptContext: { rawText: ORIGINAL },
  executedVerification: { status: 'failed', tests: { ran: ['src/widgets.test.js'], passed: false, failures: [] } },
  ...over,
});

const splitRecord = () => base({
  adhocResolution: 'decompose',
  subTaskProposals: [{ title: 'Add endpoint', rawText: 'Add GET /api/widgets.' }, { title: 'Add test', rawText: 'Test GET /api/widgets.' }],
  candidateSplitProposals: [{ title: 'Add endpoint', rawText: 'Add GET /api/widgets.' }, { title: 'Add test', rawText: 'Test GET /api/widgets.' }],
});

test('a split prompt has no finished-diff, safe-to-apply or claim/criterion reject wording', () => {
  const text = buildVerdictPrompt(splitRecord(), { flags: [] }, '');
  for (const s of FORBIDDEN_FOR_SPLIT) assert.ok(!text.includes(s), `split prompt must not contain: ${s}`);
});

test('a split prompt keeps the coverage test and the full original request', () => {
  const text = buildVerdictPrompt(splitRecord(), { flags: [] }, '');
  assert.ok(text.includes('COVERAGE IS THE MAIN TEST'));
  assert.ok(text.includes(ORIGINAL));
  assert.ok(text.includes('Judge whether these sub-tasks together deliver the ORIGINAL REQUEST.'));
});

test('a split prompt offers only the split reject words', () => {
  const text = buildVerdictPrompt(splitRecord(), { flags: [] }, '');
  assert.ok(text.includes('  plan-gap: '));
  assert.ok(text.includes('  beyond-the-item: '));
  assert.ok(text.includes('  other: '));
  assert.ok(!text.includes('  code-defect: '));
  assert.ok(!text.includes('  diff-did-not-apply: '));
});

test('a non-split (implemented) prompt keeps the finished-diff block, the safe-to-apply sentence and every reject word', () => {
  const text = buildVerdictPrompt(base({ adhocResolution: 'implemented' }), { flags: [] }, '');
  assert.ok(text.includes('RESULT ON THE FINISHED DIFF'));
  assert.ok(text.includes('safe to apply as-is'));
  assert.ok(text.includes('  claim-contradicts-output: '));
  assert.ok(text.includes('  criterion-not-checked: '));
  assert.ok(text.includes('  code-defect: '));
});

const WORDS_OF_AN_IMPLEMENTATION = ['standing in for the real content the task asked for', 'does it touch every file/requirement', 'merely for containing no implementation'];

test('a split prompt says there is no code by design and asks for nothing an implementation would have', () => {
  for (const record of [splitRecord(), base({ source: 'manual', adhocResolution: 'decompose' })]) {
    const text = buildVerdictPrompt(record, { flags: [] }, '');
    assert.ok(text.includes('THIS IS A SPLIT PLAN, not an implementation'));
    assert.ok(text.includes('Missing code, a missing diff or missing test output is never a reason to REJECT this split'));
    assert.ok(text.indexOf('is never a reason to REJECT this split') < text.indexOf('Respond with EXACTLY one'));
    for (const s of WORDS_OF_AN_IMPLEMENTATION) assert.ok(!text.includes(s), `split prompt must not contain: ${s}`);
  }
});

test('a split prompt still refuses hedging pieces and still asks who gets every requirement', () => {
  const text = buildVerdictPrompt(splitRecord(), { flags: [] }, '');
  assert.ok(text.includes('Also REJECT if the sub-tasks consist mainly of meta-commentary, hedging, or a refusal'));
  assert.ok(text.includes('does it give every file/requirement the task named to a sub-task?'));
  assert.ok(text.includes('Reject if it is fabricated, over-broad, or the fact-check flags a real problem.'));
});

test('an implemented draft keeps the words it had', () => {
  const text = buildVerdictPrompt(base({ adhocResolution: 'implemented' }), { flags: [] }, '');
  for (const s of WORDS_OF_AN_IMPLEMENTATION) assert.ok(text.includes(s), s);
  assert.ok(!text.includes('THIS IS A SPLIT PLAN'));
});
