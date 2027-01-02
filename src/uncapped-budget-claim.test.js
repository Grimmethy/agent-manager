'use strict';
require('./test-tmp-cleanup');

// A run with no turn cap that tags itself budget-exhausted is not an early stop. Real resolveAgenticDraft and rejectRetryCheck; no model, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { resolveAgenticDraft } = require('./agentic-draft-common.js');
const { rejectRetryCheck, buildFeedbackString } = require('./reject-retry-check.js');
const { priorAttemptAnalysisBlock } = require('./local-agentic-write-draft.js');
const { stripBudgetClaim } = require('./implement-stop-reason.js');

const CLAIM = 'I read src/x.js:10.\nI ran out of turns before editing.\nRESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted';
const uncapped = () => ({ turnsUsed: 6, model: 'claude-x', cap: null, stoppedBy: null });
const capped = () => ({ turnsUsed: 6, model: 'local', cap: 35, stoppedBy: null });

function run(task) {
  return resolveAgenticDraft(task, { result: { turnsUsed: 6, response: CLAIM }, worktreeDir: os.tmpdir(), modelLabel: 'm' });
}

test('no cap: two budget claims are not counted and the task is not parked', () => {
  const task = { id: 't1', implementTurns: uncapped(), history: [] };
  const first = run(task);
  const second = run(task);
  for (const r of [first, second]) {
    assert.equal(r.blocked, true);
    assert.equal(r.needsClarification, undefined);
    assert.match(r.blockedReason, /no turn limit/);
    assert.doesNotMatch(r.blockedReason, /of 35/);
  }
  assert.equal(task.prematureStopCount, undefined);
  assert.ok(!task.turnBudgetExhausted);
  assert.equal(task.turnBudgetExhaustedBefore, undefined);
  assert.equal(task.retryableDraftBlock, true);
  assert.equal(task.history.filter((h) => JSON.stringify(h).includes('premature-budget-stop')).length, 0);
  assert.equal(task.history.filter((h) => JSON.stringify(h).includes('budget-claim-uncapped')).length, 2);
});

test('a cap: the early stop still counts, its history detail is text, the second one parks', () => {
  const task = { id: 't2', implementTurns: capped(), history: [] };
  run(task);
  assert.equal(task.prematureStopCount, 1);
  assert.doesNotMatch(JSON.stringify(task.history), /\[object Object\]/);
  assert.match(JSON.stringify(task.history), /early stop 1: 6 of 35 turns/);
  assert.equal(run(task).needsClarification, true);
});

test('no cap: the ordinary retry limit still ends a task that keeps claiming it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uncapped-claim-'));
  const d = {};
  for (const [k, n] of [['blockedDir', 'blocked'], ['pendingDir', 'pending'], ['adhocDir', 'adhoc'], ['needsClarificationDir', 'needs-clarification']]) {
    d[k] = path.join(root, 'queue', n);
    fs.mkdirSync(d[k], { recursive: true });
  }
  const task = { id: 't3', domain: 'adhoc', source: 'manual', implementTurns: uncapped(), history: [], isAgenticContinuation: true };
  const r = run(task);
  Object.assign(task, { blockedStage: 'draft', blockedReason: r.blockedReason, localRejectCount: 99 });
  fs.writeFileSync(path.join(d.blockedDir, 't3.json'), JSON.stringify(task));
  const summary = rejectRetryCheck({ ...d, root, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 1);
});

test('the next prompt does not repeat the claim and says there was no limit', () => {
  const task = { implementTurns: uncapped(), draftAttempts: [{ tiers: [{ tier: 'local-agentic-write', response: CLAIM }] }] };
  const block = priorAttemptAnalysisBlock(task);
  assert.match(block, /src\/x\.js:10/);
  assert.match(block, /had no turn limit/);
  assert.doesNotMatch(block, /budget-exhausted|ran out of turns before|needs-human-decision/);
  assert.match(priorAttemptAnalysisBlock({ ...task, implementTurns: capped() }), /budget-exhausted/);
  assert.doesNotMatch(buildFeedbackString({ task: { implementTurns: uncapped(), agenticContinuationNote: 'x' }, branch: 'continuation' }), /ran out of turns/);
});

test('stripping keeps a real question that has no budget tag', () => {
  const q = 'Which token should it use?\nRESOLUTION: needs-human-decision';
  assert.equal(stripBudgetClaim(q), q);
});

test('no cap: below the retry limit the watchdog sends it back', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uncapped-claim-'));
  const d = {};
  for (const [k, n] of [['blockedDir', 'blocked'], ['pendingDir', 'pending'], ['adhocDir', 'adhoc'], ['needsClarificationDir', 'needs-clarification']]) {
    d[k] = path.join(root, 'queue', n);
    fs.mkdirSync(d[k], { recursive: true });
  }
  const task = { id: 't4', domain: 'adhoc', source: 'manual', implementTurns: uncapped(), history: [] };
  const r = run(task);
  Object.assign(task, { blockedStage: 'draft', blockedReason: r.blockedReason, localRejectCount: 0 });
  fs.writeFileSync(path.join(d.blockedDir, 't4.json'), JSON.stringify(task));
  assert.equal(rejectRetryCheck({ ...d, root, recordModelOutcome: () => {} }).requeued, 1);
});
