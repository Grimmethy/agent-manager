'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Premature budget-stop handling in the reject-retry watchdog (2026-12-23). Calls the REAL rejectRetryCheck with no model and no network.
// Pattern follows src/reject-retry-check.test.js and src/inconclusive-review-retry.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { rejectRetryCheck } = require('./reject-retry-check.js');

function setupAdhocDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'premature-stop-retry-'));
  const dirs = {
    root,
    blockedDir: path.join(root, 'queue', 'blocked'),
    pendingDir: path.join(root, 'queue', 'pending'),
    adhocDir: path.join(root, 'queue', 'adhoc'),
    needsClarificationDir: path.join(root, 'queue', 'needs-clarification'),
  };
  for (const d of [dirs.blockedDir, dirs.pendingDir, dirs.adhocDir, dirs.needsClarificationDir]) fs.mkdirSync(d, { recursive: true });
  return dirs;
}

function premature(id, extra = {}) {
  return {
    id, domain: 'adhoc', source: 'manual',
    retryableDraftBlock: true, isAgenticContinuation: true,
    blockedStage: 'draft', blockedReason: 'turn budget exhausted: budget-exhausted',
    agenticContinuationNote: 'stopped early',
    priorPartialDiff: 'diff --git a/x b/x\n',
    localRejectCount: 0, history: [], ...extra,
  };
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

test('every round ends in a premature tag: the task stops after round two on the exhausted path, not requeued', () => {
  const d = setupAdhocDirs();
  // round two: the second premature tag has already been counted by agentic-draft-common.js
  fs.writeFileSync(path.join(d.blockedDir, 'premature-always.json'), JSON.stringify(premature('premature-always', { prematureStopCount: 2 })));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0, 'not requeued by the watchdog');
  assert.equal(summary.exhausted, 1, 'stopped on the exhausted path');
  assert.ok(!fs.existsSync(path.join(d.adhocDir, 'premature-always.json')), 'not put back into adhoc/');
});

test('one premature tag then a finished draft: the single premature stop is not a limit, the task still requeues', () => {
  const d = setupAdhocDirs();
  fs.writeFileSync(path.join(d.blockedDir, 'premature-once.json'), JSON.stringify(premature('premature-once', { prematureStopCount: 1 })));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 0);
  assert.equal(summary.requeued, 1, 'one premature stop is below the limit of 2');
  const out = readJson(path.join(d.adhocDir, 'premature-once.json'));
  assert.equal(out.prematureStopCount, 1, 'count is kept for the next round');
});

test('a true budget continuation is counted as today: agenticContinuationCount 1, prematureStopCount unset, still requeued', () => {
  const d = setupAdhocDirs();
  fs.writeFileSync(path.join(d.blockedDir, 'true-cont.json'), JSON.stringify(premature('true-cont', { agenticContinuationCount: 1 })));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1, 'a true continuation is still requeued');
  assert.equal(summary.exhausted, 0);
  const out = readJson(path.join(d.adhocDir, 'true-cont.json'));
  assert.equal(out.agenticContinuationCount, 1, 'continuation count unchanged');
  assert.equal(out.prematureStopCount, undefined, 'prematureStopCount not set by a true continuation');
});

test('a clean-slate readmit clears prematureStopCount', () => {
  const d = setupAdhocDirs();
  const task = { id: 'readmit-clears', domain: 'adhoc', source: 'manual', blockedStage: 'review',
    blockedReason: 'Invalid premise: src/gone.js is not in the repo', prematureStopCount: 2, localRejectCount: 0, history: [] };
  fs.writeFileSync(path.join(d.blockedDir, 'readmit-clears.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1, 'the invalid-premise readmit fires');
  const out = readJson(path.join(d.adhocDir, 'readmit-clears.json'));
  assert.equal(out.premiseReadmitCount, 1, 'clean-slate readmit happened');
  assert.equal(out.prematureStopCount, undefined, 'prematureStopCount cleared by the clean slate');
});
