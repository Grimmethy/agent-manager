'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// ROOT CAUSE (step 1 of task): A decompose parent (adhocResolution:'decompose',
// subTaskProposals set, blockedStage:'review') enters the retry entry gate because
// isReviewRejection() returns true for blockedStage:'review'. But classifyBlockedTask()
// then classifies it as non-retryable (e.g. 'unreliable-grounding' -- the sub-task
// proposals cite files that don't exist yet; they're PROPOSED, not real) and escalates
// it to needs-clarification instead of requeueing. Confirmed live 2026-11-09: task R12
// sat in queue/blocked/ for 5 minutes after review rejected the plan, then was replaced
// by hand. The fix: bypass classifyBlockedTask for this shape and treat it like any
// other genuine review rejection (same localRejectCount cap, same priorRejectionFeedback,
// same pending/ destination).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { rejectRetryCheck } = require('./reject-retry-check.js');

function makeTempQueue() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reject-retry-decompose-'));
  const blockedDir = path.join(root, 'queue', 'blocked');
  const pendingDir = path.join(root, 'queue', 'pending');
  const adhocDir = path.join(root, 'queue', 'adhoc');
  const derivedDir = path.join(root, 'queue', 'derived');
  const needsClarificationDir = path.join(root, 'queue', 'needs-clarification');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.mkdirSync(adhocDir, { recursive: true });
  fs.mkdirSync(derivedDir, { recursive: true });
  fs.mkdirSync(needsClarificationDir, { recursive: true });
  return { root, blockedDir, pendingDir, adhocDir, derivedDir, needsClarificationDir };
}

function writeTask(dir, name, task) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(task, null, 2));
}

function readTask(dir, name) {
  return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
}

function listDir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function cleanup(q) {
  try { fs.rmSync(q.root, { recursive: true, force: true }); } catch { /* ignore */ }
}

test('rejected decompose parent is moved to pending with priorRejectionFeedback set', () => {
  const q = makeTempQueue();
  try {
    const task = {
      id: 'test-decompose-1',
      status: 'blocked',
      domain: 'default',
      source: 'adhoc',
      adhocResolution: 'decompose',
      subTaskProposals: [
        { id: 'sub-1', rawText: 'do thing A' },
        { id: 'sub-2', rawText: 'do thing B' },
      ],
      blockedStage: 'review',
      blockedReason: 'Reviewer read manual-browser step as polling mechanism',
      localRejectCount: 0,
      priorRejectionFeedback: [],
    };
    writeTask(q.blockedDir, 'test-decompose-1.json', task);

    const summary = rejectRetryCheck({
      blockedDir: q.blockedDir,
      pendingDir: q.pendingDir,
      adhocDir: q.adhocDir,
      derivedDir: q.derivedDir,
      needsClarificationDir: q.needsClarificationDir,
      pipelineDir: path.join(q.root, 'queue'),
    });

    assert.equal(summary.requeued, 1, 'summary says requeued');
    assert.equal(summary.exhausted, 0, 'summary says not exhausted');

    // Task should be in pending/ now
    assert.ok(listDir(q.pendingDir).includes('test-decompose-1.json'), 'task moved to pending/');
    assert.equal(listDir(q.blockedDir).filter(n => n.startsWith('test-decompose-')).length, 0, 'task removed from blocked/');

    const moved = readTask(q.pendingDir, 'test-decompose-1.json');
    assert.equal(moved.redoSplit, true, 'the next pass redoes the split');
    assert.equal(moved.localRejectCount, 1, 'localRejectCount incremented to 1');
    assert.ok(Array.isArray(moved.priorRejectionFeedback) && moved.priorRejectionFeedback.length > 0, 'priorRejectionFeedback set');
    assert.ok(moved.priorRejectionFeedback.includes('Reviewer read manual-browser step as polling mechanism'),
      'priorRejectionFeedback contains the blockedReason');
    assert.equal(moved.blockedStage, 'queue', 'blockedStage cleared to queue');
  } finally {
    cleanup(q);
  }
});

test('decompose parent stops at retry cap and is escalated to needs-clarification', () => {
  const q = makeTempQueue();
  try {
    // At retryCount = MAX_LOCAL_REJECT_RETRIES (2), should be exhausted
    const task = {
      id: 'test-decompose-cap',
      status: 'blocked',
      domain: 'default',
      source: 'adhoc',
      adhocResolution: 'decompose',
      subTaskProposals: [{ id: 'sub-1', rawText: 'do thing A' }],
      blockedStage: 'review',
      blockedReason: 'plan rejected again',
      localRejectCount: 2,
      priorRejectionFeedback: ['first rejection', 'second rejection'],
      history: [],
    };
    writeTask(q.blockedDir, 'test-decompose-cap.json', task);

    const summary = rejectRetryCheck({
      blockedDir: q.blockedDir,
      pendingDir: q.pendingDir,
      adhocDir: q.adhocDir,
      derivedDir: q.derivedDir,
      needsClarificationDir: q.needsClarificationDir,
      pipelineDir: path.join(q.root, 'queue'), lanes: [],
    });

    assert.equal(summary.exhausted, 1, 'summary says exhausted');
    assert.equal(summary.requeued, 0, 'summary says not requeued');

    // Task should be in needs-clarification/ now
    assert.ok(listDir(q.needsClarificationDir).includes('test-decompose-cap.json'), 'task moved to needs-clarification/');
    assert.equal(listDir(q.blockedDir).filter(n => n.startsWith('test-decompose-')).length, 0, 'task removed from blocked/');

    const moved = readTask(q.needsClarificationDir, 'test-decompose-cap.json');
    assert.ok(moved.needsClarification, 'needsClarification set');
    assert.equal(moved.needsClarification.reason, 'decompose-plan-rejected', 'reason is decompose-plan-rejected');
  } finally {
    cleanup(q);
  }
});

test('non-decompose rejected task behaves as before (regression)', () => {
  const q = makeTempQueue();
  try {
    // A regular implementation task rejected by review
    const task = {
      id: 'test-normal-1',
      status: 'blocked',
      domain: 'default',
      source: 'adhoc',
      adhocResolution: 'implementation',
      blockedStage: 'review',
      blockedReason: 'missing test coverage',
      localRejectCount: 0,
      priorRejectionFeedback: [],
    };
    writeTask(q.blockedDir, 'test-normal-1.json', task);

    const summary = rejectRetryCheck({
      blockedDir: q.blockedDir,
      pendingDir: q.pendingDir,
      adhocDir: q.adhocDir,
      derivedDir: q.derivedDir,
      needsClarificationDir: q.needsClarificationDir,
      pipelineDir: path.join(q.root, 'queue'),
    });

    assert.equal(summary.requeued, 1, 'summary says requeued');
    assert.equal(listDir(q.blockedDir).filter(n => n.startsWith('test-normal-')).length, 0, 'task removed from blocked/');
    assert.ok(listDir(q.pendingDir).includes('test-normal-1.json'), 'task moved to pending/');
  } finally {
    cleanup(q);
  }
});

// A review that failed on infrastructure judged nothing: it is not a rejection and uses no attempt.
function runDecompose(blockedReason, localRejectCount, prior = []) {
  const q = makeTempQueue();
  try {
    writeTask(q.blockedDir, 'test-decompose-infra.json', {
      id: 'test-decompose-infra', status: 'blocked', domain: 'default', source: 'adhoc', adhocResolution: 'decompose',
      subTaskProposals: [{ id: 'sub-1', rawText: 'do thing A' }, { id: 'sub-2', rawText: 'do thing B' }],
      blockedStage: 'review', blockedReason, localRejectCount, priorRejectionFeedback: prior,
    });
    const summary = rejectRetryCheck({ blockedDir: q.blockedDir, pendingDir: q.pendingDir, adhocDir: q.adhocDir, derivedDir: q.derivedDir, needsClarificationDir: q.needsClarificationDir, pipelineDir: path.join(q.root, 'queue') });
    const where = listDir(q.pendingDir).includes('test-decompose-infra.json') ? q.pendingDir : q.needsClarificationDir;
    return { summary, task: readTask(where, 'test-decompose-infra.json'), inPending: where === q.pendingDir };
  } finally { cleanup(q); }
}

test('a review that failed on a 429 plan limit leaves localRejectCount unchanged and records the error', () => {
  const out = runDecompose('review call failed: status 429 plan limit reached', 1, ['an earlier real reason']);
  assert.equal(out.task.localRejectCount, 1, 'localRejectCount unchanged');
  assert.match(out.task.reviewInfraFailure, /429 plan limit/);
  assert.deepEqual(out.task.priorRejectionFeedback, ['an earlier real reason'], 'the infrastructure error is not given to the next pass as a reason');
  assert.equal(out.inPending, true);
});

test('a review that timed out leaves localRejectCount unchanged', () => {
  const out = runDecompose('review request timeout after 120000 ms', 0);
  assert.equal(out.task.localRejectCount, 0);
  assert.ok(out.task.reviewInfraFailure);
});

test('an infrastructure failure at the retry cap does not escalate to needs-clarification', () => {
  const out = runDecompose('review call failed: status 429 plan limit reached', 2, ['reason one']);
  assert.equal(out.inPending, true, 'requeued, not escalated');
  assert.equal(out.summary.exhausted, 0);
  assert.equal(out.task.localRejectCount, 2);
});

test('a real rejection that mentions the number 429 still counts as a rejection', () => {
  const out = runDecompose('Reviewer rejected piece 2: it edits line 429 of src/foo.js without a test', 0);
  assert.equal(out.task.localRejectCount, 1);
  assert.equal(out.task.reviewInfraFailure, undefined);
});

test('a reviewer REJECT that talks about setTimeout or a request timeout is a rejection, its reasons reach the next pass and an attempt is used', () => {
  const reason = 'REJECT [category: plan-gap] The draft drops the criterion that the module has no setInterval or self-re-arming setTimeout and keeps a request timeout';
  const out = runDecompose(reason, 0);
  assert.equal(out.task.localRejectCount, 1, 'the attempt is counted');
  assert.equal(out.task.reviewInfraFailure, undefined, 'not stored as an infrastructure failure');
  assert.ok(out.task.priorRejectionFeedback.includes(reason), 'the reviewer reasons go to the next pass');
});

// Chain step 4: at the retry cap, one last redraft on the biggest lane before the plan is parked.
const LANES = [{ id: 'small', tier: 8 }, { id: 'mid', tier: 35 }, { id: 'big', tier: 120 }];
function runAtCap(extra, lanes) {
  const q = makeTempQueue();
  try {
    writeTask(q.blockedDir, 'test-decompose-cap.json', {
      id: 'test-decompose-cap', status: 'blocked', domain: 'default', source: 'adhoc', adhocResolution: 'decompose',
      subTaskProposals: [{ id: 'sub-1', rawText: 'a' }, { id: 'sub-2', rawText: 'b' }],
      blockedStage: 'review', blockedReason: 'Reviewer rejected: piece 2 has no tests', localRejectCount: 2, priorRejectionFeedback: ['reason one'], ...extra,
    });
    const summary = rejectRetryCheck({ blockedDir: q.blockedDir, pendingDir: q.pendingDir, adhocDir: q.adhocDir, derivedDir: q.derivedDir, needsClarificationDir: q.needsClarificationDir, pipelineDir: path.join(q.root, 'queue'), lanes });
    const inPending = listDir(q.pendingDir).includes('test-decompose-cap.json');
    return { summary, inPending, task: readTask(inPending ? q.pendingDir : q.needsClarificationDir, 'test-decompose-cap.json') };
  } finally { cleanup(q); }
}

test('at the retry cap the plan is requeued once with only the biggest lane left to claim it, and the reasons are kept', () => {
  const out = runAtCap({}, LANES);
  assert.equal(out.inPending, true);
  assert.equal(out.summary.exhausted, 0);
  assert.equal(out.task.strongerTierTried, true);
  assert.deepEqual(out.task.avoidLanes.sort(), ['mid', 'small']);
  assert.ok(out.task.priorRejectionFeedback.includes('reason one') && out.task.priorRejectionFeedback.includes('Reviewer rejected: piece 2 has no tests'));
});

test('a plan rejected again after the stronger attempt is escalated with the reasons', () => {
  const out = runAtCap({ strongerTierTried: true, avoidLanes: ['small', 'mid'], localRejectCount: 3 }, LANES);
  assert.equal(out.inPending, false);
  assert.equal(out.summary.exhausted, 1);
  assert.equal(out.task.needsClarification.reason, 'decompose-plan-rejected');
  assert.ok(out.task.priorRejectionFeedback.includes('reason one'));
});

test('with no stronger tier configured the plan is escalated at the cap as before', () => {
  for (const lanes of [[], [{ id: 'a', tier: 35 }, { id: 'b', tier: 35 }], [{ id: 'a' }, { id: 'b' }]]) {
    const out = runAtCap({}, lanes);
    assert.equal(out.inPending, false, JSON.stringify(lanes));
    assert.equal(out.task.strongerTierTried, undefined);
  }
});

test('strongerTierAvoid leaves the task untouched and keeps earlier avoided lanes', () => {
  const { strongerTierAvoid } = require('./lib/stronger-tier-retry.js');
  const task = { avoidLanes: ['other'] };
  assert.deepEqual(strongerTierAvoid(task, LANES, {}).sort(), ['mid', 'other', 'small']);
  assert.deepEqual(task, { avoidLanes: ['other'] });
  assert.equal(strongerTierAvoid(task, LANES, { AGENT_MANAGER_LANE_AVOIDANCE: 'off' }), null);
});
