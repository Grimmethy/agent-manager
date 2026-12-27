'use strict';

// Empty-draft refusal (2026-12-01 incident): an adhoc implement draft whose record holds
// neither an implementResponse nor a rawDiff must come back needs-work before any vote is
// spent. A no-changes-needed, decompose or research draft, and any non-adhoc draft, is left
// alone by this gate.
//
// Run: node --test src/review-task-empty-draft.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AGENT_MANAGER_REPO_ROOT = require('os').tmpdir();
process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY = 'false';
process.env.AGENT_MANAGER_REVIEW_INERT_CHECK = 'false';
process.env.AGENT_MANAGER_REVIEW_SKIPPATH_RULE = 'false';
process.env.AGENT_MANAGER_REVIEW_UNDEFINED_CHECK = 'false';
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_REPO_ROOT;

// Same neutralisation as review-task.test.js: the real plugin must not load here.
{
  const configModule = require('./config.js');
  configModule.ensureRegistered = () => {};
}

const { reviewTask } = require('./review-task.js');

const REASON = 'the draft is empty: no code and no diff';

function adhocTask(overrides = {}) {
  return {
    id: 'empty-draft-test-1',
    domain: 'adhoc',
    source: 'manual',
    title: 'Refuse empty drafts',
    planResponse: '1. Edit src/review-task.js.',
    implementResponse: '',
    adhocResolution: 'implemented',
    ...overrides,
  };
}

// A vote spy that records every call and throws if it is reached without being expected.
function voteSpy(calls) {
  return async () => { calls.push(1); throw new Error('vote must not be called'); };
}

// A vote spy that approves, so an unchanged draft is free to run to a vote.
function approveSpy(calls) {
  return async () => { calls.push(1); return { verdict: 'APPROVE', votes: [], response: 'APPROVE: ok' }; };
}

test('an empty adhoc implement draft (no code, no diff) is needs-work before any vote', async () => {
  const calls = [];
  const task = adhocTask();
  const result = await reviewTask(task, { localMajorityVote: voteSpy(calls), recordModelOutcome: () => {} });
  assert.equal(result.verdict, 'needs-work');
  assert.equal(result.blockedReason, REASON);
  assert.deepEqual(result.reasons, [REASON]);
  assert.equal(calls.length, 0, 'no vote call may be spent on an empty draft');
  assert.ok(task.history.some((h) => h.stage === 'needs-work' && h.detail === REASON));
});

test('a whitespace-only implementResponse with no rawDiff is also needs-work with zero votes', async () => {
  const calls = [];
  const task = adhocTask({ implementResponse: '   \n\t ' });
  const result = await reviewTask(task, { localMajorityVote: voteSpy(calls), recordModelOutcome: () => {} });
  assert.equal(result.verdict, 'needs-work');
  assert.equal(result.blockedReason, REASON);
  assert.equal(calls.length, 0);
});

test('an adhoc draft that carries a rawDiff is not refused as empty', async () => {
  const calls = [];
  const task = adhocTask({ rawDiff: 'diff --git a/x.js b/x.js\n+added line\n' });
  let result = null;
  try {
    result = await reviewTask(task, { localMajorityVote: approveSpy(calls), recordModelOutcome: () => {} });
  } catch (e) { /* later gates may need more fixture; only the empty-draft routing matters here */ }
  assert.ok(!(result && result.blockedReason === REASON));
  assert.ok(!task.history.some((h) => h.stage === 'needs-work' && h.detail === REASON));
});

test('a no-changes-needed answer with an empty implementResponse is unchanged by the empty-draft gate', async () => {
  const calls = [];
  const task = adhocTask({ adhocResolution: 'no-changes-needed' });
  let result = null;
  try {
    result = await reviewTask(task, { localMajorityVote: approveSpy(calls), recordModelOutcome: () => {} });
  } catch (e) { /* later gates may need more fixture; only the empty-draft routing matters here */ }
  assert.ok(!(result && result.blockedReason === REASON));
  assert.ok(!task.history.some((h) => h.stage === 'needs-work' && h.detail === REASON));
});

test('decompose and research resolutions with an empty draft are unchanged by the empty-draft gate', async () => {
  for (const adhocResolution of ['decompose', 'research']) {
    const calls = [];
    const task = adhocTask({ adhocResolution });
    let result = null;
    try {
      result = await reviewTask(task, { localMajorityVote: approveSpy(calls), recordModelOutcome: () => {} });
    } catch (e) { /* later gates may need more fixture; only the empty-draft routing matters here */ }
    assert.ok(!(result && result.blockedReason === REASON), adhocResolution);
    assert.ok(!task.history.some((h) => h.stage === 'needs-work' && h.detail === REASON), adhocResolution);
  }
});

test('a non-adhoc draft with an empty implementResponse is not refused by the empty-draft gate', async () => {
  const calls = [];
  const task = adhocTask({ domain: 'default', source: 'trouble_log', adhocResolution: undefined });
  let result = null;
  try {
    result = await reviewTask(task, { localMajorityVote: approveSpy(calls), recordModelOutcome: () => {} });
  } catch (e) { /* later gates may need more fixture; only the empty-draft routing matters here */ }
  assert.ok(!(result && result.blockedReason === REASON));
  assert.ok(!task.history.some((h) => h.stage === 'needs-work' && h.detail === REASON));
});

// 2026-12-14: a summary with an empty diff section is not a draft either.
const NO_DIFF = 'the draft has a summary but no diff: nothing to review';

test('an implemented record with a summary, an empty rawDiff and nothing after === DIFF === is needs-work with zero votes', async () => {
  for (const implementResponse of ['Changed the gate.\n\n=== DIFF ===\n', 'Changed the gate.\n\n=== DIFF ===', 'Changed the gate in src/x.js.']) {
    const calls = [];
    const task = adhocTask({ implementResponse, rawDiff: '' });
    const result = await reviewTask(task, { localMajorityVote: voteSpy(calls), recordModelOutcome: () => {} });
    assert.equal(result.verdict, 'needs-work', implementResponse);
    assert.equal(result.blockedReason, NO_DIFF);
    assert.equal(calls.length, 0, 'no vote call may be spent');
    assert.ok(task.history.some((h) => h.stage === 'needs-work' && h.detail === NO_DIFF));
  }
});

test('a summary whose diff lives after the === DIFF === marker (no rawDiff) is not refused as having no diff', async () => {
  const calls = [];
  const task = adhocTask({ implementResponse: 'Changed x.\n\n=== DIFF ===\ndiff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b\n' });
  let result = null;
  try {
    result = await reviewTask(task, { localMajorityVote: approveSpy(calls), recordModelOutcome: () => {} });
  } catch (e) { /* later gates may need more fixture; only the routing matters here */ }
  assert.ok(!(result && result.blockedReason === NO_DIFF));
  assert.ok(!task.history.some((h) => h.stage === 'needs-work' && h.detail === NO_DIFF));
});

test('decompose, research and no-changes-needed records, which have no diff, are not refused as having no diff', async () => {
  for (const adhocResolution of ['decompose', 'research', 'no-changes-needed', undefined, 'other']) {
    const calls = [];
    const task = adhocTask({ adhocResolution, implementResponse: '1. first piece\n2. second piece' });
    let result = null;
    try {
      result = await reviewTask(task, { localMajorityVote: approveSpy(calls), recordModelOutcome: () => {} });
    } catch (e) { /* later gates may need more fixture; only the routing matters here */ }
    assert.ok(!(result && result.blockedReason === NO_DIFF), adhocResolution);
    assert.ok(!task.history.some((h) => h.stage === 'needs-work' && h.detail === NO_DIFF), adhocResolution);
  }
});
