'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for reject-retry-check.js's rejectRetryCheck() -- previously had zero test
// coverage. Written after a real live bug (2026-08-17): a task that hit the retry cap got
// its 'exhausted' history event re-appended on EVERY tick forever (nothing here ever moves
// or deletes an exhausted task out of blocked/), confirmed live via one real task that
// accumulated 20+ duplicate entries over ~12 minutes before being caught.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { rejectRetryCheck, isReviewRejection, isPreCritiqueBlock, isPreImplementBlock, isDraftFailureBlock, isStructurallyOversizedDraftFailure, isPlanDegenerateBlock, isImplementDegenerateBlock, alreadyEscalatedSinceLastReadmission, isReviewVerdictAdvisoryProseSource } = require('./reject-retry-check.js');

function setupDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reject-retry-test-'));
  const blockedDir = path.join(root, 'queue', 'blocked');
  const pendingDir = path.join(root, 'queue', 'pending');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.mkdirSync(pendingDir, { recursive: true });
  return { root, blockedDir, pendingDir };
}

function writeBlockedTask(blockedDir, id, extra = {}) {
  const task = { id, blockedStage: 'review', blockedReason: 'fabricated reference', history: [], ...extra };
  fs.writeFileSync(path.join(blockedDir, `${id}.json`), JSON.stringify(task, null, 2));
  return task;
}

test('rejectRetryCheck requeues a review-rejected task under the retry cap', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { localRejectCount: 0 });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(pendingDir, 'task-1.json')));
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')));
  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.localRejectCount, 1);
});

test('rejectRetryCheck with pipelineDir omitted derives the ghost root from needsClarificationDir and still requeues', () => {
  const { root, blockedDir, pendingDir } = setupDirs();
  const needsClarificationDir = path.join(root, 'queue', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });
  writeBlockedTask(blockedDir, 'task-fallback', { localRejectCount: 0 });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(pendingDir, 'task-fallback.json')));
});

test('a noAutoRetry source counts as checked (summary.checked++ runs before the opt-out) but requeues nothing', () => {
  clearRegistry();
  registerTaskSource('fixture_wiki_transcript_extract', { priority: 90, next: () => null, noAutoRetry: true });
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'wiki-task-3', { source: 'fixture_wiki_transcript_extract', localRejectCount: 0 });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.checked, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'wiki-task-3.json')));
  clearRegistry();
});

test('rejectRetryCheck clears stale planResponse/implementResponse on a genuine review-rejection requeue (AC-131)', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    localRejectCount: 0,
    planResponse: '# Plan\n1. Do the thing.',
    implementResponse: '{"mode":"edit","file":"x.js","find":"a","replace":"b"}',
  });

  rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.planResponse, undefined, 'stale plan must not survive a review-rejection requeue');
  assert.equal(requeued.implementResponse, undefined, 'stale implement response must not survive a review-rejection requeue');
  // priorRejectionFeedback is the rejection SIGNAL the next plan pass should read -- must
  // survive the same clearing that wipes the stale draft itself.
  assert.ok(Array.isArray(requeued.priorRejectionFeedback) && requeued.priorRejectionFeedback.length > 0);
  assert.ok(requeued.history.some((h) => h.stage === 'requeued' && /cleared stale plan\/implement state/.test(h.detail || '')));
});

// 2026-09-19, ghost-in-the-machine retroactive audit (pipeline_forensics blocked/ bucket):
// blockedStage/blockedReason used to survive this exact requeue untouched -- local-draft.js's
// draftTask() reads task.blockedStage as a LIVE gate right after critique on the NEXT
// attempt, so a stale leftover value short-circuited every subsequent automatic attempt
// straight back to 'blocked' using the FIRST rejection's wording, no matter what the fresh
// redraft actually produced. Confirmed live: a real pipeline_forensics task's attempts 3 and
// 4 produced genuinely different, well-structured 4600/5702-char reports, but both were
// blocked with the byte-identical reason describing attempt 1's 339-char draft.
test('rejectRetryCheck clears stale blockedStage/blockedReason on a genuine review-rejection requeue, not just planResponse/implementResponse', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    localRejectCount: 0,
    blockedStage: 'review',
    blockedReason: 'fabricated reference',
  });

  rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.blockedStage, undefined, 'a stale blockedStage must not survive a review-rejection requeue -- it gates local-draft.js\'s next attempt as a live "already blocked" check');
  assert.equal(requeued.blockedReason, undefined, 'a stale blockedReason must not survive a review-rejection requeue');
  // The reason is still preserved for the next redraft's prompt -- just no longer live-gated.
  assert.ok(Array.isArray(requeued.priorRejectionFeedback) && requeued.priorRejectionFeedback.includes('fabricated reference'));
});

test('rejectRetryCheck does NOT clear planResponse/implementResponse for a retryable draft-block continuation (not a review rejection)', () => {
  const { blockedDir, pendingDir } = setupDirs();
  const task = {
    id: 'task-1', domain: 'adhoc', source: 'manual',
    blockedStage: 'draft', blockedReason: 'agentic continuation', retryableDraftBlock: true,
    isAgenticContinuation: true, agenticContinuationCount: 1, agenticContinuationNote: 'ran out of turns partway through',
    planResponse: '# Plan\n1. Do the thing.',
    implementResponse: 'partial progress notes',
    history: [], localRejectCount: 0,
  };
  fs.writeFileSync(path.join(blockedDir, 'task-1.json'), JSON.stringify(task, null, 2));

  rejectRetryCheck({ blockedDir, pendingDir, adhocDir: path.join(blockedDir, '..', 'adhoc'), recordModelOutcome: () => {} });

  const adhocDir = path.join(blockedDir, '..', 'adhoc');
  const requeued = JSON.parse(fs.readFileSync(path.join(adhocDir, 'task-1.json'), 'utf8'));
  // A continuation must build ON the prior plan, not restart from nothing.
  assert.equal(requeued.planResponse, '# Plan\n1. Do the thing.');
});

test('rejectRetryCheck stamps exhausted exactly once when the retry cap is hit, not on every call', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { localRejectCount: 2 });

  const first = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
  assert.equal(first.exhausted, 1);
  const afterFirst = JSON.parse(fs.readFileSync(path.join(blockedDir, 'task-1.json'), 'utf8'));
  assert.equal(afterFirst.history.filter((h) => h.stage === 'exhausted').length, 1);

  // Simulate several more ticks against the same still-blocked task -- the real-world
  // scenario that produced 20+ duplicate entries before this fix.
  for (let i = 0; i < 5; i++) {
    rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
  }
  const afterMany = JSON.parse(fs.readFileSync(path.join(blockedDir, 'task-1.json'), 'utf8'));
  assert.equal(afterMany.history.filter((h) => h.stage === 'exhausted').length, 1, 'must never re-append a duplicate exhausted event');
});

test('rejectRetryCheck ignores an apply-stage failure (not a review rejection)', () => {
  const { blockedDir, pendingDir } = setupDirs();
  const task = { id: 'task-1', history: [] }; // no blockedStage -- e.g. a real apply-time git failure
  fs.writeFileSync(path.join(blockedDir, 'task-1.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'must be left alone in blocked/');
});

test('rejectRetryCheck returns an all-zero summary when blockedDir does not exist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reject-retry-test-'));
  const summary = rejectRetryCheck({ blockedDir: path.join(root, 'nope'), pendingDir: path.join(root, 'pending') });
  assert.deepEqual(summary, { checked: 0, requeued: 0, exhausted: 0, recovered: 0, errors: 0 });
});

// --- adhoc-specific routing (2026-08-30) ---------------------------------------------
function setupAdhocDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reject-retry-adhoc-'));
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

test('an adhoc review-rejection under the cap is requeued to queue/adhoc/, not queue/pending/', () => {
  const d = setupAdhocDirs();
  const task = { id: 'adhoc-x', domain: 'adhoc', source: 'manual', blockedStage: 'review', blockedReason: 'cited app.py is fabricated', localRejectCount: 0, history: [] };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-x.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'adhoc-x.json')), 'lands in queue/adhoc/');
  assert.ok(!fs.existsSync(path.join(d.pendingDir, 'adhoc-x.json')));
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-x.json'), 'utf8'));
  assert.deepEqual(out.priorRejectionFeedback, ['cited app.py is fabricated']);
});

test('a status:blocked adhoc task stranded in queue/adhoc/ is picked up (not only queue/blocked/)', () => {
  const d = setupAdhocDirs();
  const task = { id: 'adhoc-stranded', domain: 'adhoc', source: 'manual', status: 'blocked',
    blockedStage: 'review', blockedReason: 'cited a value nowhere in grounding', localRejectCount: 0, history: [] };
  fs.writeFileSync(path.join(d.adhocDir, 'adhoc-stranded.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-stranded.json'), 'utf8'));
  assert.equal(out.localRejectCount, 1);
  assert.equal(out.status, 'pending', 'terminal block state cleared so the next tick does not re-requeue it');
  assert.deepEqual(out.priorRejectionFeedback, ['cited a value nowhere in grounding']);

  // second tick: not re-requeued (status no longer 'blocked')
  const again = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(again.requeued, 0);
});

test('a status:blocked adhoc task in queue/adhoc/ at the retry cap escalates to needs-clarification', () => {
  const d = setupAdhocDirs();
  const task = { id: 'adhoc-cap', domain: 'adhoc', source: 'manual', status: 'blocked',
    blockedStage: 'review', blockedReason: 'never produced a real diff', localRejectCount: 2, history: [] };
  fs.writeFileSync(path.join(d.adhocDir, 'adhoc-cap.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(!fs.existsSync(path.join(d.adhocDir, 'adhoc-cap.json')));
  assert.ok(fs.existsSync(path.join(d.needsClarificationDir, 'adhoc-cap.json')));
});

test('a non-blocked adhoc task in queue/adhoc/ is left completely alone', () => {
  const d = setupAdhocDirs();
  const task = { id: 'adhoc-fresh', domain: 'adhoc', source: 'manual', history: [] };
  fs.writeFileSync(path.join(d.adhocDir, 'adhoc-fresh.json'), JSON.stringify(task));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.deepEqual(summary, { checked: 0, requeued: 0, exhausted: 0, recovered: 0, errors: 0 });
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'adhoc-fresh.json')));
});

test('an agentic continuation is requeued to adhoc/ even past the redraft cap, without burning a redraft slot, with a "continue from here" feedback', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-cont', domain: 'adhoc', source: 'manual',
    retryableDraftBlock: true, isAgenticContinuation: true, agenticContinuationCount: 1,
    agenticContinuationNote: 'ran out of turns; still need the /api/plugins/marketplace route and the test file',
    priorPartialDiff: 'diff --git a/python/dashboard/app.py ...',
    blockedReason: 'ran out of turns mid-implementation -- continuation 1/2',
    localRejectCount: 2, // already at the blind-redraft cap -- must NOT block the continuation
    history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-cont.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0, 'not treated as exhausted despite localRejectCount 2');
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-cont.json'), 'utf8'));
  assert.equal(out.localRejectCount, 2, 'continuation does not spend a redraft slot');
  assert.equal(out.isAgenticContinuation, true, 'flag kept so resolveAgenticDraft can enforce the cap next pass');
  assert.match(out.priorRejectionFeedback.join('\n'), /CONTINUATION, not a fresh start/);
  assert.match(out.priorRejectionFeedback.join('\n'), /still need the \/api\/plugins\/marketplace route/);
  assert.equal(out.agenticContinuationNote, undefined, 'consumed');
  // 2026-09-20: the diff is KEPT (the next pass applies it to its fresh worktree) and the note says the edits are already applied, instead of
  // pasting a 6000-char slice of the diff into the prompt for the model to re-apply by hand.
  assert.equal(out.priorPartialDiff, task.priorPartialDiff, 'kept so the next pass can apply it to its worktree');
  assert.match(out.priorRejectionFeedback.join('\n'), /ALREADY APPLIED to your worktree/);
  assert.doesNotMatch(out.priorRejectionFeedback.join('\n'), /diff --git a\/python\/dashboard\/app\.py/, 'the diff text is no longer pasted into the prompt');
});

test('a REJECTED decompose that carried landed edits keeps them as the next pass\'s starting point (priorPartialDiff), instead of redrafting from scratch', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-rej-carried', domain: 'adhoc', source: 'manual', adhocResolution: 'decompose',
    blockedStage: 'review', blockedReason: 'the decomposed sub-tasks omit the core deliverable',
    carriedPartialDiff: 'diff --git a/x.tsx b/x.tsx\n--- a/x.tsx\n+++ b/x.tsx\n@@ -1 +1 @@\n-a\n+b\n',
    localRejectCount: 0, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-rej-carried.json'), JSON.stringify(task));

  rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-rej-carried.json'), 'utf8'));
  assert.equal(out.priorPartialDiff, task.carriedPartialDiff);
  assert.equal(out.carriedPartialDiff, undefined);
  assert.match(out.priorRejectionFeedback.join('\n'), /ALREADY APPLIED to your worktree/);
  assert.match(out.priorRejectionFeedback.join('\n'), /omit the core deliverable/, 'the rejection reason is still fed forward');
});

test('an adhoc no-changes-needed rejection that exhausts retries -> queue/needs-clarification/ with a pre-filled question', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-nc', domain: 'adhoc', source: 'manual', adhocResolution: 'no-changes-needed',
    blockedStage: 'review', blockedReason: 'only covers prompt data, not gallery images',
    localRejectCount: 2, priorRejectionFeedback: ['first reason', 'second reason'], history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-nc.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'adhoc-nc.json')), 'moved out of blocked/');
  const p = path.join(d.needsClarificationDir, 'adhoc-nc.json');
  assert.ok(fs.existsSync(p));
  const out = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(out.needsClarification.reason, 'review-exhausted');
  assert.match(out.needsClarification.openQuestions, /RESOLUTION: no-changes-needed/);
  assert.match(out.needsClarification.openQuestions, /first reason/);
  assert.match(out.needsClarification.openQuestions, /EXTEND an existing feature/);
  assert.ok(out.history.some((h) => h.stage === 'needs-clarification'));
});

test('the needs-clarification escalation is idempotent across ticks', () => {
  const d = setupAdhocDirs();
  const task = { id: 'adhoc-idem', domain: 'adhoc', source: 'manual', blockedStage: 'review', blockedReason: 'r', localRejectCount: 2, history: [{ stage: 'needs-clarification', at: 'x' }] };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-idem.json'), JSON.stringify(task));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.exhausted, 1);
  // already escalated on a prior tick -> left where it is, not re-moved / re-stamped
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'adhoc-idem.json')));
});

test('a NON-adhoc, non-candidateFulfillment exhausted rejection keeps the original "stamp and stay in blocked/" behaviour', () => {
  const d = setupAdhocDirs();
  const task = { id: 'arch-x', source: 'trouble_log', blockedStage: 'review', blockedReason: 'r', localRejectCount: 2, history: [] };
  fs.writeFileSync(path.join(d.blockedDir, 'arch-x.json'), JSON.stringify(task));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.exhausted, 1);
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'arch-x.json')), 'non-adhoc stays in blocked/');
  assert.ok(!fs.existsSync(path.join(d.needsClarificationDir, 'arch-x.json')));
  const out = JSON.parse(fs.readFileSync(path.join(d.blockedDir, 'arch-x.json'), 'utf8'));
  assert.ok(out.history.some((h) => h.stage === 'exhausted'));
  assert.equal(out.needsClarification, undefined);
});

// 2026-09-18 (brain-dump bd-1789702787675): a candidate-fulfillment source (the whole
// "_fix" family: observability_fix, performance_fix, pipeline_forensics_fix, ...) used to
// fall into the exact same permanent "stamp and stay in blocked/" dead end as any other
// non-adhoc source above -- confirmed live via 10 real blocked _fix tasks, 9 of which sat
// re-flagged by context-trim-sweep's own contextTrimFlag (a disposition nothing ever
// consumed) for up to 12 days with zero resolution. These now get the SAME real
// escalation adhoc always had, just with fulfillment-shaped question text.

test('a candidateFulfillment source (a "_fix" task) exhausted rejection NOW escalates to needs-clarification', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = {
    id: 'obs-fix-1', source: 'fixture_observability_fix', blockedStage: 'review',
    blockedReason: "The draft's find string does not match the actual source code.",
    localRejectCount: 2, priorRejectionFeedback: ['first rejection reason'], history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-fix-1.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'obs-fix-1.json')), 'moved out of blocked/');
  const p = path.join(d.needsClarificationDir, 'obs-fix-1.json');
  assert.ok(fs.existsSync(p), 'landed in needs-clarification/, not stuck in blocked/');
  const out = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(out.needsClarification.reason, 'review-exhausted');
  assert.match(out.needsClarification.openQuestions, /first rejection reason/);
  assert.match(out.needsClarification.openQuestions, /find string does not match/);
  assert.match(out.needsClarification.openQuestions, /already fixed/);
  assert.ok(out.history.some((h) => h.stage === 'needs-clarification'));
  clearRegistry();
});

test('a candidateFulfillment source one below the redraft cap is requeued, NOT escalated to needs-clarification', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = {
    id: 'obs-fix-under', source: 'fixture_observability_fix', blockedStage: 'review', blockedReason: 'r',
    localRejectCount: 1, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-fix-under.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  assert.ok(!fs.existsSync(path.join(d.needsClarificationDir, 'obs-fix-under.json')), 'a task under the cap must not be escalated');
  clearRegistry();
});

test('a candidateFulfillment source exactly at the redraft cap escalates with the exact exhausted and needs-clarification history details', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = {
    id: 'obs-fix-exact', source: 'fixture_observability_fix', blockedStage: 'review', blockedReason: 'r',
    localRejectCount: 2, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-fix-exact.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  const out = JSON.parse(fs.readFileSync(path.join(d.needsClarificationDir, 'obs-fix-exact.json'), 'utf8'));
  const exhaustedEvents = out.history.filter((h) => h.stage === 'exhausted');
  assert.equal(exhaustedEvents.length, 1);
  assert.equal(exhaustedEvents[0].detail, '2/2 retries used');
  const ncEvents = out.history.filter((h) => h.stage === 'needs-clarification');
  assert.equal(ncEvents.length, 1);
  assert.equal(ncEvents[0].detail, 'escalated to a human after exhausting redraft retries');
  clearRegistry();
});

test('a candidateFulfillment source exactly at the redraft cap is MOVED out of blocked/ into needs-clarification/ with a needsClarification record', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = {
    id: 'obs-fix-moved', source: 'fixture_observability_fix', blockedStage: 'review', blockedReason: 'r',
    localRejectCount: 2, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-fix-moved.json'), JSON.stringify(task));

  rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'obs-fix-moved.json')), 'escalated task must leave blocked/');
  const out = JSON.parse(fs.readFileSync(path.join(d.needsClarificationDir, 'obs-fix-moved.json'), 'utf8'));
  assert.equal(typeof out.needsClarification, 'object');
  assert.ok(typeof out.needsClarification.openQuestions === 'string' && out.needsClarification.openQuestions.length > 0, 'a pre-filled question must be attached');
  assert.equal(out.localRejectCount, 2, 'escalation does not change the redraft count');
  assert.equal(out.needsClarification.reason, 'review-exhausted', 'an unclassifiable reason falls back to review-exhausted, not design-decision');
  clearRegistry();
});

test('a candidateFulfillment source exactly at the redraft cap records history in the exact order exhausted then needs-clarification, with no other stages', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = {
    id: 'obs-fix-order', source: 'fixture_observability_fix', blockedStage: 'review', blockedReason: 'r',
    localRejectCount: 2, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-fix-order.json'), JSON.stringify(task));

  rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  const out = JSON.parse(fs.readFileSync(path.join(d.needsClarificationDir, 'obs-fix-order.json'), 'utf8'));
  assert.deepEqual(out.history.map((h) => h.stage), ['exhausted', 'needs-clarification']);
  clearRegistry();
});

test('a candidateFulfillment source exhaustion escalation is idempotent across ticks, same as adhoc', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = {
    id: 'obs-fix-idem', source: 'fixture_observability_fix', blockedStage: 'review', blockedReason: 'r',
    localRejectCount: 2, history: [{ stage: 'needs-clarification', at: 'x' }],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-fix-idem.json'), JSON.stringify(task));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.exhausted, 1);
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'obs-fix-idem.json')), 'already escalated on a prior tick -- left where it is');
  clearRegistry();
});

test('a noAutoRetry source\'s review-rejected task is left exactly as-is, never requeued', () => {
  clearRegistry();
  registerTaskSource('fixture_wiki_transcript_extract', { priority: 90, next: () => null, noAutoRetry: true });
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'wiki-task-1', { source: 'fixture_wiki_transcript_extract', localRejectCount: 0 });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'wiki-task-1.json')), 'left in blocked/, not requeued');
  assert.ok(!fs.existsSync(path.join(pendingDir, 'wiki-task-1.json')));
  const untouched = JSON.parse(fs.readFileSync(path.join(blockedDir, 'wiki-task-1.json'), 'utf8'));
  assert.equal(untouched.localRejectCount, 0, 'not even the reject count is bumped -- this sweep never touched it');
  clearRegistry();
});

test('a noAutoRetry source at the retry cap is still just left in blocked/, never escalated to needs-clarification either', () => {
  clearRegistry();
  registerTaskSource('fixture_wiki_transcript_extract', { priority: 90, next: () => null, noAutoRetry: true });
  const d = setupAdhocDirs();
  writeBlockedTask(d.blockedDir, 'wiki-task-2', { source: 'fixture_wiki_transcript_extract', localRejectCount: 2 });

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'wiki-task-2.json')));
  assert.ok(!fs.existsSync(path.join(d.needsClarificationDir, 'wiki-task-2.json')));
  clearRegistry();
});

// 2026-09-19 (ghost-in-the-machine retroactive audit, sibling finding to bd-1789702787675
// above): the advisoryProse "_review" TRIAGE-stage siblings of the "_fix" family
// (performance_review, function_length_review, observability_review(_digest),
// change_review, staleness_audit, second_brain_opportunities) fall into the exact same
// dead end -- confirmed live via 6 of the 10 tasks remaining in queue/blocked/ after the
// fulfillment fix shipped. pipeline_forensics/pipeline_debrief are deliberately excluded
// (cursor-based creation makes an exhausted window's own tasks usually already moot, not
// something a human needs to individually triage).

test('isReviewVerdictAdvisoryProseSource: true for a real advisoryProse review-verdict source, excludes the cursor-based ones', () => {
  clearRegistry();
  registerTaskSource('fixture_performance_review', { priority: 80, next: () => null, advisoryProse: true });
  registerTaskSource('pipeline_forensics', { priority: 44, next: () => null, advisoryProse: true });
  registerTaskSource('pipeline_debrief', { priority: 95, next: () => null, advisoryProse: true });
  registerTaskSource('fixture_plain_adhoc_like', { priority: 50, next: () => null });
  assert.equal(isReviewVerdictAdvisoryProseSource('fixture_performance_review'), true);
  assert.equal(isReviewVerdictAdvisoryProseSource('pipeline_forensics'), false, 'cursor-based -- deliberately excluded');
  assert.equal(isReviewVerdictAdvisoryProseSource('pipeline_debrief'), false, 'cursor-based -- deliberately excluded');
  assert.equal(isReviewVerdictAdvisoryProseSource('fixture_plain_adhoc_like'), false, 'not advisoryProse at all');
  clearRegistry();
});

test('an advisoryProse review-verdict source (e.g. performance_review) exhausted rejection escalates to needs-clarification', () => {
  clearRegistry();
  registerTaskSource('fixture_performance_review', { priority: 80, next: () => null, advisoryProse: true });
  const d = setupAdhocDirs();
  const task = {
    id: 'perf-review-1', source: 'fixture_performance_review', blockedStage: 'review',
    blockedReason: 'The draft is a refusal to render a verdict, which violates the requirement to produce a decisive GENUINE or FALSE POSITIVE verdict.',
    localRejectCount: 2, priorRejectionFeedback: ['earlier rejection: missing GENUINE label'], history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'perf-review-1.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'perf-review-1.json')), 'moved out of blocked/');
  const p = path.join(d.needsClarificationDir, 'perf-review-1.json');
  assert.ok(fs.existsSync(p), 'landed in needs-clarification/, not stuck in blocked/ forever');
  const out = JSON.parse(fs.readFileSync(p, 'utf8'));
  // 2026-09-22: the reason now reflects classifyBlockedTask's own precise, retryable
  // category (this blockedReason's "refusal to render a verdict" matches the
  // refusal-no-changes-needed keyword class) instead of a blanket 'design-decision' --
  // see reject-retry-check.js's own comment at this assignment for the full incident.
  assert.equal(out.needsClarification.reason, 'refusal-no-changes-needed');
  assert.match(out.needsClarification.openQuestions, /earlier rejection: missing GENUINE label/);
  assert.match(out.needsClarification.openQuestions, /refusal to render a verdict/);
  assert.match(out.needsClarification.openQuestions, /GENUINE\/FALSE POSITIVE\/UNCERTAIN/);
  assert.ok(out.history.some((h) => h.stage === 'needs-clarification'));
  clearRegistry();
});

test('an exhausted candidate-fulfillment task with an unclassifiable blockedReason is labelled review-exhausted', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = {
    id: 'obs-fix-genuine', source: 'fixture_observability_fix', blockedStage: 'review',
    blockedReason: 'REJECT (votes: 2/3 real)', // matches no REASON_CATEGORIES keyword, no structural classifier
    localRejectCount: 2, priorRejectionFeedback: [], history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-fix-genuine.json'), JSON.stringify(task));
  rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  const out = JSON.parse(fs.readFileSync(path.join(d.needsClarificationDir, 'obs-fix-genuine.json'), 'utf8'));
  assert.equal(out.needsClarification.reason, 'review-exhausted', 'an uncategorized exhaustion says review-exhausted; a worker-asked question keeps design-decision');
  clearRegistry();
});

test('pipeline_forensics stays in the original "stamp and stay in blocked/" behaviour, not escalated, even though it is advisoryProse', () => {
  clearRegistry();
  registerTaskSource('pipeline_forensics', { priority: 44, next: () => null, advisoryProse: true });
  const d = setupAdhocDirs();
  const task = { id: 'forensics-x', source: 'pipeline_forensics', blockedStage: 'review', blockedReason: 'r', localRejectCount: 2, history: [] };
  fs.writeFileSync(path.join(d.blockedDir, 'forensics-x.json'), JSON.stringify(task));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.exhausted, 1);
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'forensics-x.json')), 'cursor-based source stays in blocked/, not escalated');
  assert.ok(!fs.existsSync(path.join(d.needsClarificationDir, 'forensics-x.json')));
  clearRegistry();
});

// --- 2026-09-01: an adhoc tier-3 draft-stage block a redraft could plausibly fix
// (resolveAgenticDraft stamps task.retryableDraftBlock -- turn-budget exhaustion OR a
// malformed decompose) is now retried, not a permanent dead end. -----------------------

test('an adhoc turn-budget-exhausted block is requeued to queue/adhoc/ with an edit-early feedback line', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-tb', domain: 'adhoc', source: 'manual', retryableDraftBlock: true, turnBudgetExhausted: true,
    blockedReason: 'Agentic implement pass exhausted its turn budget without making any edits -- likely needs grounding or a smaller scope',
    localRejectCount: 0, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-tb.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'adhoc-tb.json')), 'lands in queue/adhoc/');
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-tb.json'), 'utf8'));
  assert.equal(out.localRejectCount, 1);
  assert.equal(out.turnBudgetExhausted, undefined, 'flags cleared on requeue');
  assert.equal(out.retryableDraftBlock, undefined, 'flags cleared on requeue');
  assert.equal(out.priorRejectionFeedback.length, 1);
  assert.match(out.priorRejectionFeedback[0], /made ZERO edits/);
  assert.match(out.priorRejectionFeedback[0], /edit_file within the first few turns/);
});

test('an adhoc diff-substance block is requeued with the pointed adhocDiffSubstanceFeedback', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-ds', domain: 'adhoc', source: 'manual', retryableDraftBlock: true,
    adhocDiffSubstanceFeedback: 'Your diff only created/edited documentation (docs/adr/0021-x.md). That is not the deliverable -- implement the actual change in python/dashboard/templates/index.html.',
    blockedReason: 'Agentic implement pass produced a diff that is not a real implementation -- diff only touches documentation',
    localRejectCount: 0, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-ds.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-ds.json'), 'utf8'));
  assert.equal(out.localRejectCount, 1);
  assert.equal(out.adhocDiffSubstanceFeedback, undefined, 'consumed on requeue');
  assert.equal(out.priorRejectionFeedback.length, 1);
  assert.match(out.priorRejectionFeedback[0], /only created\/edited documentation/);
  assert.match(out.priorRejectionFeedback[0], /index\.html/);
});

test('an adhoc no-changes-needed claim block is requeued with the pointed adhocNoChangesClaimFeedback', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-ncc', domain: 'adhoc', source: 'manual', retryableDraftBlock: true,
    adhocNoChangesClaimFeedback: 'You answered RESOLUTION: no-changes-needed but gave no "Already covered:" block. List every concrete object the request names with a real file:symbol citation.',
    blockedReason: 'Agentic implement pass resolved no-changes-needed but no "Already covered:" block at all',
    localRejectCount: 0, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-ncc.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-ncc.json'), 'utf8'));
  assert.equal(out.localRejectCount, 1);
  assert.equal(out.adhocNoChangesClaimFeedback, undefined, 'consumed on requeue');
  assert.equal(out.priorRejectionFeedback.length, 1);
  assert.match(out.priorRejectionFeedback[0], /Already covered/);
});

test('an adhoc malformed-decompose block is requeued with a decompose-format feedback line', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-md', domain: 'adhoc', source: 'manual', retryableDraftBlock: true,
    blockedReason: 'Agentic implement pass said RESOLUTION: decompose but did not follow it with a valid JSON array of at least 2 {title, rawText} sub-tasks',
    localRejectCount: 0, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-md.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-md.json'), 'utf8'));
  assert.equal(out.localRejectCount, 1);
  assert.equal(out.retryableDraftBlock, undefined);
  assert.match(out.priorRejectionFeedback[0], /chose RESOLUTION: decompose but the sub-task JSON was malformed/);
  assert.match(out.priorRejectionFeedback[0], /valid JSON array of 2\+ objects/);
  assert.doesNotMatch(out.priorRejectionFeedback[0], /made ZERO edits/);
});

test('an adhoc decompose-into-one re-scope block is requeued with promptContext.rawText swapped in', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-rs', domain: 'adhoc', source: 'manual', retryableDraftBlock: true,
    rescopedFromDecompose: true, rescopedRawText: 'add POST /api/chat/inject to python/dashboard/app.py',
    promptContext: { rawText: 'the original broader ask' },
    blockedReason: 'Agentic pass re-scoped this to a single sharper sub-task; requeued once for a focused implement pass',
    localRejectCount: 0, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-rs.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-rs.json'), 'utf8'));
  assert.equal(out.promptContext.rawText, 'add POST /api/chat/inject to python/dashboard/app.py');
  assert.equal(out.rescopedFromDecompose, true, 'kept for the escalation cap');
  assert.equal(out.rescopedRawText, undefined, 'consumed');
  assert.match(out.priorRejectionFeedback[0], /Do not decompose again/);
});

test('an adhoc infra-error block is requeued to queue/adhoc/ with the retry-the-operation feedback line', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-infra', domain: 'adhoc', source: 'manual', retryableDraftBlock: true,
    infraErrorRetry: true, infraErrorBefore: true,
    infraErrorNote: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nrun_bash returned ETIMEDOUT on every `node --check` call.',
    blockedReason: 'Agentic implement pass tagged BLOCKER-TYPE: infra-error -- a tool/environment failure, not a design question, requeued for a clean retry',
    localRejectCount: 0, history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-infra.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'adhoc-infra.json')), 'lands in queue/adhoc/');
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-infra.json'), 'utf8'));
  assert.equal(out.localRejectCount, 1);
  assert.equal(out.infraErrorRetry, undefined, 'transient flag cleared on requeue');
  assert.equal(out.infraErrorNote, undefined, 'consumed on requeue');
  assert.equal(out.infraErrorBefore, true, 'sticky flag retained for the exhaustion-reason check');
  assert.equal(out.retryableDraftBlock, undefined);
  assert.equal(out.priorRejectionFeedback.length, 1);
  assert.match(out.priorRejectionFeedback[0], /tool\/environment failure/);
  assert.match(out.priorRejectionFeedback[0], /ETIMEDOUT/);
});

test('an exhausted infra-error task escalates with reason:infra-error, not design-decision', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-infra-cap', domain: 'adhoc', source: 'manual', retryableDraftBlock: true, infraErrorBefore: true,
    blockedReason: 'Agentic implement pass tagged BLOCKER-TYPE: infra-error',
    localRejectCount: 2, priorRejectionFeedback: ['x', 'y'], history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-infra-cap.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  const out = JSON.parse(fs.readFileSync(path.join(d.needsClarificationDir, 'adhoc-infra-cap.json'), 'utf8'));
  assert.equal(out.needsClarification.reason, 'infra-error');
});

// --- forbidden-path gate-bug re-admission (2026-09-09): a block that named one of the
// task's OWN declared targets is a now-fixed adhoc-diff-sanity false positive; the system
// re-admits it clean-slate rather than dead-ending / needing an operator requeue. --------

const FORBIDDEN_TARGET_BLOCK_REASON =
  'Agentic implement pass produced a diff that is not a real implementation -- diff touches '
  + 'python/dashboard/templates/index.html (matches forbidden "python/dashboard/templates/index.html") '
  + '-- the task explicitly says not to';

function forbiddenPathReadmitTask(extra = {}) {
  return {
    id: 'adhoc-fp', domain: 'adhoc', source: 'manual', status: 'blocked',
    title: 'Decompose python/dashboard/templates/index.html — wire up the 4 new file(s)',
    lastGoodPlan: '# PLAN\nUsing `edit_file` on `python/dashboard/templates/index.html`, insert the four `<script>` tags.\n## CRITERIA:\n- No other lines in `index.html` were modified.',
    retryableDraftBlock: true, adhocResolution: 'needs-human-decision',
    blockedReason: FORBIDDEN_TARGET_BLOCK_REASON,
    priorRejectionFeedback: [
      'A prior attempt spent its whole turn budget exploring and made ZERO edits.',
      'Your diff modified python/dashboard/templates/index.html, which the task EXPLICITLY forbids ("index.html"). Discard those changes entirely.',
    ],
    localRejectCount: 2, turnBudgetExhaustedBefore: true,
    history: [{ stage: 'needs-clarification', at: '2026-09-08T10:02:11Z' }],
    ...extra,
  };
}

test('a forbidden-path block that named one of the task\'s own declared targets is re-admitted clean-slate, not exhausted', () => {
  const d = setupAdhocDirs();
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-fp.json'), JSON.stringify(forbiddenPathReadmitTask()));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'adhoc-fp.json')), 'back in queue/adhoc/');
  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'adhoc-fp.json')));
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-fp.json'), 'utf8'));
  assert.equal(out.localRejectCount, undefined, 'retry budget reset');
  assert.equal(out.priorRejectionFeedback, undefined, 'poisoned "index.html is forbidden" feedback dropped');
  assert.equal(out.blockedReason, undefined);
  assert.equal(out.turnBudgetExhaustedBefore, undefined);
  assert.equal(out.forbiddenPathReadmitted, true, 're-admission is stamped so it happens at most once');
  assert.ok(out.history.some((h) => h.stage === 'requeued' && /own declared edit targets/.test(h.detail)));
});

test('the forbidden-path re-admission fires at most once (forbiddenPathReadmitted stamp)', () => {
  const d = setupAdhocDirs();
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-fp.json'),
    JSON.stringify(forbiddenPathReadmitTask({ forbiddenPathReadmitted: true })));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0, 'not re-admitted a second time');
  // localRejectCount 2 + already-escalated history -> normal exhaustion path, left in place
  assert.equal(summary.exhausted, 1);
  assert.ok(!fs.existsSync(path.join(d.adhocDir, 'adhoc-fp.json')));
});

test('a forbidden-path block naming a genuine NON-target file is NOT re-admitted', () => {
  const d = setupAdhocDirs();
  const task = forbiddenPathReadmitTask({
    id: 'adhoc-fp-real',
    blockedReason: 'Agentic implement pass produced a diff that is not a real implementation -- diff touches src/git-runner.js (matches forbidden "src/git-runner.js") -- the task explicitly says not to',
    priorRejectionFeedback: ['Your diff modified src/git-runner.js, which the task EXPLICITLY forbids ("src/git-runner.js").'],
    history: [],
  });
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-fp-real.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  // localRejectCount 2, no prior needs-clarification event -> real exhaustion escalation
  assert.equal(summary.requeued, 0);
  const out = JSON.parse(fs.readFileSync(path.join(d.needsClarificationDir, 'adhoc-fp-real.json'), 'utf8'));
  assert.equal(out.needsClarification.reason, 'review-exhausted');
});

test('an adhoc retryable draft block at the retry cap escalates to needs-clarification (honest, after real retries)', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-tb2', domain: 'adhoc', source: 'manual', retryableDraftBlock: true, turnBudgetExhausted: true,
    blockedReason: 'exhausted its turn budget without making any edits',
    localRejectCount: 2, priorRejectionFeedback: ['made ZERO edits (1)', 'made ZERO edits (2)'], history: [],
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-tb2.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  const p = path.join(d.needsClarificationDir, 'adhoc-tb2.json');
  assert.ok(fs.existsSync(p), 'escalated to needs-clarification/');
  const out = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.match(out.needsClarification.openQuestions, /could not get this past review after 3 attempts/);

  // Ghost-in-the-Machine (2026-09-09): a retry-cap escalation with no re-admission
  // signature is ghost debt -- one side-finding tagged to the concept.
  const inbox = path.join(d.root, 'queue', 'side-findings-inbox');
  const sf = fs.readdirSync(inbox).map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
  const debt = sf.find((r) => r.stage === 'ghost-debt' && r.taskId === 'adhoc-tb2');
  assert.ok(debt, 'a ghost-debt side-finding was filed');
  assert.equal(debt.conceptId, 'concept-ghost-in-the-machine-0dbeea');
});

test('a NON-adhoc task carrying retryableDraftBlock is NOT requeued (guarded on isAdhocTask)', () => {
  const d = setupAdhocDirs();
  const task = { id: 'nonadhoc-tb', source: 'trouble_log', retryableDraftBlock: true, blockedReason: 'r', localRejectCount: 0, history: [] };
  fs.writeFileSync(path.join(d.blockedDir, 'nonadhoc-tb.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'nonadhoc-tb.json')), 'left in blocked/');
});

// --- unreliable-grounding escalation (2026-09-06) -------------------------------------
// Root-caused live via pipeline-forensics-fix-ac-8: windowFetchedFileContent falls back
// to anchorConfidence:'none' when it can't find the candidate's cited code at all, and
// refreshCandidateFetchedFiles() re-derives that SAME deterministic result from the SAME
// unchanged file on every retry -- so a blind requeue can only ever reproduce the
// identical failure. Must escalate on the FIRST rejection, not after burning the full
// retry cap on guaranteed repeats.
const { hasUnreliableGrounding } = require('./blocked-task-classifiers.js');

function unreliableGroundingTask(overrides = {}) {
  return {
    id: 'pff-ac8', source: 'pipeline_forensics_fix', blockedStage: 'review',
    blockedReason: 'the draft is a refusal citing insufficient grounding', localRejectCount: 0, history: [],
    promptContext: {
      fetchedFiles: [{ path: 'src/local-draft.js', content: '[LOW-CONFIDENCE GROUNDING...]', anchorConfidence: 'none' }],
    },
    ...overrides,
  };
}

test('hasUnreliableGrounding is true when any fetchedFiles entry has anchorConfidence:none', () => {
  assert.equal(hasUnreliableGrounding(unreliableGroundingTask()), true);
});

test('hasUnreliableGrounding is false for strong/weak confidence or no fetchedFiles at all', () => {
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: [{ anchorConfidence: 'strong' }] } }), false);
  assert.equal(hasUnreliableGrounding({ promptContext: { fetchedFiles: [{ anchorConfidence: 'weak' }] } }), false);
  assert.equal(hasUnreliableGrounding({ promptContext: {} }), false);
  assert.equal(hasUnreliableGrounding({}), false);
});

test('a review rejection with anchorConfidence:none escalates to needs-clarification on the FIRST rejection, not after 2 more retries', () => {
  const d = setupAdhocDirs();
  const task = unreliableGroundingTask({ localRejectCount: 0 });
  fs.writeFileSync(path.join(d.blockedDir, 'pff-ac8.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'pff-ac8.json')));
  const p = path.join(d.needsClarificationDir, 'pff-ac8.json');
  assert.ok(fs.existsSync(p), 'escalated straight to needs-clarification/, not requeued to pending/');
  const out = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(out.needsClarification.reason, 'unreliable-grounding');
  assert.match(out.needsClarification.openQuestions, /src\/local-draft\.js/);
  assert.match(out.needsClarification.openQuestions, /blind requeue cannot fix this/);
  assert.ok(out.history.some((h) => h.stage === 'needs-clarification'));
});

test('applies to non-adhoc, non-candidateFulfillment-specific sources alike -- gated on grounding, not on source', () => {
  const d = setupAdhocDirs();
  const task = unreliableGroundingTask({ id: 'obs-x', source: 'observability_fix', domain: 'default' });
  fs.writeFileSync(path.join(d.blockedDir, 'obs-x.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(fs.existsSync(path.join(d.needsClarificationDir, 'obs-x.json')));
});

test('does not re-escalate a task already carrying a needs-clarification history entry', () => {
  const d = setupAdhocDirs();
  const task = unreliableGroundingTask({ history: [{ stage: 'needs-clarification', at: '2026-01-01T00:00:00Z' }] });
  fs.writeFileSync(path.join(d.blockedDir, 'pff-ac8.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  // Falls through to the ordinary retry-cap path instead of looping the escalation --
  // localRejectCount 0 is under the cap, so this becomes a normal (if likely futile) requeue.
  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
});

test('a task with only strong/weak-confidence grounding is NOT escalated -- falls through to the ordinary retry path', () => {
  const d = setupAdhocDirs();
  const task = unreliableGroundingTask({
    promptContext: { fetchedFiles: [{ path: 'src/foo.js', content: 'real content', anchorConfidence: 'strong' }] },
  });
  fs.writeFileSync(path.join(d.blockedDir, 'pff-ac8.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
});

// --- AC-13b: guard against blind re-queueing of feasibility-gated tasks (2026-09-06) --
// AC-13a (local-agentic-write-draft.js's detectExternalDependency) stamps
// needsClarification.reason='external-dependency' on a task that's structurally
// impossible for the sandbox. A stale blockedStage:'review' from an earlier, unrelated
// rejection cycle must never let this sweep blindly re-queue it back into the
// local-agentic-write tier -- retrying can never change "this needs a human to
// provision an external resource first."

test('a review-rejected task ALSO stamped external-dependency is never requeued, under the cap', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'ext-under-cap', domain: 'adhoc', source: 'manual', status: 'blocked',
    blockedStage: 'review', blockedReason: 'stale rejection from an earlier cycle', localRejectCount: 0, history: [],
    needsClarification: { reason: 'external-dependency', openQuestions: ['confirm the resource'] },
  };
  fs.writeFileSync(path.join(d.adhocDir, 'ext-under-cap.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'ext-under-cap.json')), 'left exactly where it was, not re-queued into the write tier');
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'ext-under-cap.json'), 'utf8'));
  assert.equal(out.localRejectCount, 0, 'never touched -- not treated as a spent retry');
});

test('a review-rejected task ALSO stamped external-dependency at the retry cap is left alone, not re-stamped design-decision', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'ext-at-cap', domain: 'adhoc', source: 'manual', status: 'blocked',
    blockedStage: 'review', blockedReason: 'never produced a real diff', localRejectCount: 2, history: [],
    needsClarification: { reason: 'external-dependency', openQuestions: ['confirm the resource'] },
  };
  fs.writeFileSync(path.join(d.adhocDir, 'ext-at-cap.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 0, 'must not run the generic exhaustion/escalation path at all');
  assert.ok(!fs.existsSync(path.join(d.needsClarificationDir, 'ext-at-cap.json')), 'not moved -- it is already the caller\'s job to have filed this appropriately');
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'ext-at-cap.json'), 'utf8'));
  assert.equal(out.needsClarification.reason, 'external-dependency', 'the specific reason must survive untouched, never overwritten with the generic design-decision one');
});

test('checked is incremented exactly once for a skipped external-dependency task, not twice', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'ext-count', domain: 'adhoc', source: 'manual', status: 'blocked',
    blockedStage: 'review', blockedReason: 'r', localRejectCount: 0, history: [],
    needsClarification: { reason: 'external-dependency', openQuestions: [] },
  };
  fs.writeFileSync(path.join(d.adhocDir, 'ext-count.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.checked, 1);
});

test('a plain review rejection with no needsClarification field at all is unaffected by the AC-13b guard', () => {
  const d = setupAdhocDirs();
  const task = { id: 'ordinary', domain: 'adhoc', source: 'manual', blockedStage: 'review', blockedReason: 'r', localRejectCount: 0, history: [] };
  fs.writeFileSync(path.join(d.blockedDir, 'ordinary.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 1);
});

// --- unified fault-side registry (2026-09-06) -----------------------------------------
// reject-retry-check.js now consults src/blocked-task-classifiers.js's
// classifyBlockedTask() for the non-retryable decision, generalizing AC-13b's specific
// "already carries needsClarification.reason==='external-dependency'" check to "already
// carries ANY needsClarification, from ANY prior mechanism" -- once a human decision is
// flagged, nothing here should ever re-decide it.
test('a task carrying a needsClarification for an UNRELATED reason (not external-dependency) is also left untouched', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'some-other-nc', domain: 'adhoc', source: 'manual', status: 'blocked',
    blockedStage: 'review', blockedReason: 'stale rejection from an earlier cycle', localRejectCount: 0, history: [],
    needsClarification: { reason: 'design-decision', openQuestions: 'some unrelated prior question' },
  };
  fs.writeFileSync(path.join(d.adhocDir, 'some-other-nc.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 0);
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'some-other-nc.json'), 'utf8'));
  assert.equal(out.needsClarification.reason, 'design-decision', 'left exactly as it was, never re-decided');
  assert.equal(out.localRejectCount, 0);
});

test('a non-retryable classification with no pre-existing needsClarification stamps one using the classifier registry, with category+faultSide in the history detail', () => {
  const d = setupAdhocDirs();
  const task = unreliableGroundingTask({ localRejectCount: 0 });
  fs.writeFileSync(path.join(d.blockedDir, 'pff-ac8.json'), JSON.stringify(task));

  rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  const out = JSON.parse(fs.readFileSync(path.join(d.needsClarificationDir, 'pff-ac8.json'), 'utf8'));
  const ncEvent = out.history.find((h) => h.stage === 'needs-clarification');
  assert.match(ncEvent.detail, /unreliable-grounding \(harness-side\)/);
});

// --- isReviewRejection: reviewInconclusive carve-out (2026-09-14, hub bd-1788969231749) --
// Inconclusive vs real REJECT are conflated across the whole pipeline: this function used
// to key only on blockedStage:'review', so local-draft.js's two stochastic harness gates
// (postImplementCheck, implement-critique.js's grounding-failed gate) -- which also set
// blockedStage:'review' -- silently inherited the blind-redraft behavior meant for a
// genuine reviewer REJECT. task.reviewInconclusive, stamped only at those two real gate
// sites, is the structured signal that lets this function (and any other downstream
// consumer) tell them apart.
test('isReviewRejection returns false when reviewInconclusive is set, even with blockedStage:"review"', () => {
  assert.equal(isReviewRejection({ blockedStage: 'review', reviewInconclusive: true }), false);
});

test('isReviewRejection returns true for a genuine review rejection (blockedStage:"review", no reviewInconclusive flag)', () => {
  assert.equal(isReviewRejection({ blockedStage: 'review' }), true);
});

// --- deterministic-review-recovery (2026-09-16) -----------------------------------------
// Real incident: 2 brain_dump_sort tasks blocked 2026-09-07 by belongsToProject:"Projects"
// (a Second-Brain vault folder name mistaken for a tracked project label); a 2026-09-11 fix
// auto-corrects exactly this to null, but both tasks were non-adhoc, so the OLD "non-adhoc
// stays in blocked/ forever" exhaustion path stranded them -- found stale 5+ days later,
// confirmed to pass the CURRENT validator with zero redraft needed.

const { registerTaskSource, clearRegistry } = require('./task-source-registry.js');

function setupDirsWithApproved() {
  const d = setupDirs();
  const approvedDir = path.join(d.root, 'queue', 'approved');
  fs.mkdirSync(approvedDir, { recursive: true });
  return { ...d, approvedDir };
}

test('deterministic-review-recovery: a blocked task whose source rule now passes is auto-approved, no redraft', () => {
  clearRegistry();
  registerTaskSource('fake_det_review', {
    priority: 1,
    next: () => null,
    deterministicReview: true,
    deterministicReviewValidate: (task) => (task.implementResponse === 'good' ? { ok: true } : { ok: false, reason: 'bad' }),
  });
  const { blockedDir, pendingDir, approvedDir } = setupDirsWithApproved();
  writeBlockedTask(blockedDir, 'dr-1', {
    source: 'fake_det_review', localRejectCount: 2, implementResponse: 'good',
    blockedReason: 'Deterministic review: the old, now-fixed rule',
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {} });

  assert.equal(summary.recovered, 1);
  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 0);
  assert.ok(!fs.existsSync(path.join(blockedDir, 'dr-1.json')), 'moved out of blocked/');
  assert.ok(fs.existsSync(path.join(approvedDir, 'dr-1.json')), 'landed in approved/');
  const moved = JSON.parse(fs.readFileSync(path.join(approvedDir, 'dr-1.json'), 'utf8'));
  assert.equal(moved.blockedReason, undefined);
  assert.equal(moved.blockedStage, undefined);
  assert.equal(moved.reviewProvider, 'deterministic-review-recovery');
  assert.ok(moved.history.some((h) => h.stage === 'approved' && /deterministic-review-recovery/.test(h.detail)));
  clearRegistry();
});

test('deterministic-review-recovery: a blocked task whose source rule STILL fails falls through to the normal retry/exhaust path, untouched by recovery', () => {
  clearRegistry();
  registerTaskSource('fake_det_review', {
    priority: 1,
    next: () => null,
    deterministicReview: true,
    deterministicReviewValidate: () => ({ ok: false, reason: 'still bad' }),
  });
  const { blockedDir, pendingDir, approvedDir } = setupDirsWithApproved();
  writeBlockedTask(blockedDir, 'dr-2', { source: 'fake_det_review', localRejectCount: 0, implementResponse: 'still-bad' });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {} });

  assert.equal(summary.recovered, 0);
  assert.equal(summary.requeued, 1, 'still under the retry cap -- normal requeue path handles it');
  assert.ok(!fs.existsSync(path.join(approvedDir, 'dr-2.json')));
  clearRegistry();
});

test('deterministic-review-recovery: a source with no deterministicReviewValidate registered is unaffected (ordinary requeue)', () => {
  clearRegistry();
  const { blockedDir, pendingDir, approvedDir } = setupDirsWithApproved();
  writeBlockedTask(blockedDir, 'dr-3', { source: 'manual', localRejectCount: 0 });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {} });

  assert.equal(summary.recovered, 0);
  assert.equal(summary.requeued, 1);
  clearRegistry();
});

// 2026-09-16, real regression: the deterministic-review-recovery tests above all register
// a FAKE source directly via registerTaskSource(), which exercises the RECOVERY LOGIC
// correctly but never proves the real, built-in brain_dump_sort source is actually
// reachable from reject-retry-check.js's own standalone CLI entry point (`node reject-
// retry-check.js`, a fresh process with no other module having required task-sources.js
// first) -- confirmed live: the feature shipped, unit tests green, and was completely
// inert in production because nothing in this file required task-sources.js, so
// getRegisteredSource('brain_dump_sort') returned undefined every time. This test does
// NOT register anything itself -- it only requires this module (as the real CLI does) and
// checks the registry brain_dump_sort actually landed in, catching a reintroduction of
// the exact same wiring gap.
test('the real, built-in brain_dump_sort source is actually registered after requiring this module, in a genuinely FRESH process (regression: task-sources.js must be required as a side effect)', () => {
  // A real child process, not a require-cache trick: this is the exact real-world shape
  // of the bug -- `node reject-retry-check.js` (scripts/queue-watcher.sh's own real
  // invocation) starts a FRESH process with an empty task-source registry. Forcing a
  // re-require inside THIS process risks colliding with other registries (model-profile,
  // etc.) that clearRegistry() doesn't reset -- a real, separate process sidesteps that
  // entirely and proves the actual thing that matters: the registry is populated by the
  // time reject-retry-check.js's own code can look a source up, with no other module
  // having required task-sources.js first.
  const out = require('child_process').execFileSync(
    process.execPath,
    ['-e', "require('./reject-retry-check.js'); const { getRegisteredSource } = require('./task-source-registry.js'); const e = getRegisteredSource('brain_dump_sort'); console.log(JSON.stringify({ found: !!e, hasValidate: !!(e && typeof e.deterministicReviewValidate === 'function') }));"],
    { cwd: __dirname, encoding: 'utf8' },
  );
  const result = JSON.parse(out.trim());
  assert.equal(result.found, true, 'brain_dump_sort must be registered once reject-retry-check.js has been required, in a real fresh process');
  assert.equal(result.hasValidate, true);
});

test('requeue clears adhocNoChangesClaimFeedback but preserves coordination flags', () => {
  const d = setupAdhocDirs();
  const task = {
    id: 'adhoc-sentinel', domain: 'adhoc', source: 'manual', blockedStage: 'review',
    localRejectCount: 0, history: [],
    retryableDraftBlock: true,
    adhocNoChangesClaimFeedback: 'should-be-cleared',
    // Coordination flag set by the decompose/rescope path (resolveAgenticDraft) -- the
    // GUARD at the requeue-delete site in reject-retry-check.js forbids a blanket
    // delete here; this test pins that guard.
    decomposeDirective: 'sentinel-must-survive',
  };
  fs.writeFileSync(path.join(d.blockedDir, 'adhoc-sentinel.json'), JSON.stringify(task));

  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'adhoc-sentinel.json')), 'moved out of queue/blocked/');
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'adhoc-sentinel.json')), 'lands in queue/adhoc/');
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'adhoc-sentinel.json'), 'utf8'));
  // The feedback value must be CLEARED from the requeued file...
  assert.equal(out.adhocNoChangesClaimFeedback, undefined, 'adhocNoChangesClaimFeedback must not survive the requeue');
  // ...and its value must be preserved in priorRejectionFeedback for the next pass.
  assert.ok(Array.isArray(out.priorRejectionFeedback), 'priorRejectionFeedback must be an array');
  assert.ok(out.priorRejectionFeedback.includes('should-be-cleared'), 'original feedback value must be present in priorRejectionFeedback');
  // ...while the coordination sentinel must reach the next pass intact.
  assert.equal(out.decomposeDirective, 'sentinel-must-survive', 'decomposeDirective must survive the requeue');
});

// 2026-09-17: blockedStage:'pre-critique' (local-draft.js's hard pre-critique guard,
// added 2026-09-16) shipped with no retry-check coverage -- these tasks were entirely
// invisible to this sweep's entry gate (isReviewRejection/retryableDraftBlock only), so
// they sat in queue/blocked/ forever with zero chance of ever redrafting past the bad
// citation. See isPreCritiqueBlock's own header in reject-retry-check.js.

test('isPreCritiqueBlock recognizes blockedStage:pre-critique', () => {
  assert.equal(isPreCritiqueBlock({ blockedStage: 'pre-critique' }), true);
  assert.equal(isPreCritiqueBlock({ blockedStage: 'review' }), false);
  assert.equal(isPreCritiqueBlock({}), false);
});

test('rejectRetryCheck requeues a pre-critique missing-file block under the retry cap', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedStage: 'pre-critique',
    blockedReason: 'implementResponse cites src/does-not-exist.js, which is not a file in this repo',
    localRejectCount: 0,
    planResponse: '# Plan\n1. Fix the thing.',
    implementResponse: '{"mode":"edit","file":"src/does-not-exist.js","find":"a","replace":"b"}',
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(pendingDir, 'task-1.json')));
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')));
  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.localRejectCount, 1);
  // The bad implementResponse must not carry forward as "prior work" to build on...
  assert.equal(requeued.implementResponse, undefined, 'stale implement response must not survive a pre-critique requeue');
  // ...but the plan itself is kept -- it wasn't what cited the nonexistent file.
  assert.equal(requeued.planResponse, '# Plan\n1. Fix the thing.', 'planResponse must survive a pre-critique requeue');
  assert.ok(requeued.priorRejectionFeedback.some((f) => /does-not-exist\.js/.test(f)), 'feedback must name the offending citation');
  assert.ok(requeued.history.some((h) => h.stage === 'requeued' && /cleared stale implementResponse/.test(h.detail || '')));
});

test('rejectRetryCheck exhausts a non-adhoc pre-critique block at the retry cap without escalating to needs-clarification', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedStage: 'pre-critique',
    blockedReason: 'implementResponse cites src/does-not-exist.js, which is not a file in this repo',
    localRejectCount: 2,
  });
  const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'non-adhoc exhausted task stays in blocked/');
  assert.ok(!fs.existsSync(path.join(needsClarificationDir, 'task-1.json')));
  const stayed = JSON.parse(fs.readFileSync(path.join(blockedDir, 'task-1.json'), 'utf8'));
  assert.ok(stayed.history.some((h) => h.stage === 'exhausted'));
});

// 2026-09-17: blockedStage:'pre-implement' (local-draft.js's hard PRE-implementation
// guard, plan-target-guard.js's planTargetGuard) blocks a plan citing a missing edit
// target BEFORE the implement pass runs at all -- one stage earlier than pre-critique.
// Wired into this entry gate in the SAME change that introduces the blockedStage. See
// isPreImplementBlock's own header in reject-retry-check.js.

test('isPreImplementBlock recognizes blockedStage:pre-implement', () => {
  assert.equal(isPreImplementBlock({ blockedStage: 'pre-implement' }), true);
  assert.equal(isPreImplementBlock({ blockedStage: 'pre-critique' }), false);
  assert.equal(isPreImplementBlock({}), false);
});

test('rejectRetryCheck requeues a pre-implement missing-file block under the retry cap', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedStage: 'pre-implement',
    blockedReason: 'plan cites missing-file target(s): src/does-not-exist.js',
    localRejectCount: 0,
    planResponse: '# Plan\n1. Edit src/does-not-exist.js to fix the thing.',
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.localRejectCount, 1);
  // The plan itself named the bad target -- nothing usable to carry forward.
  assert.equal(requeued.planResponse, undefined, 'stale plan must not survive a pre-implement requeue');
  assert.equal(requeued.implementResponse, undefined);
  assert.ok(requeued.priorRejectionFeedback.some((f) => /does-not-exist\.js/.test(f)), 'feedback must name the offending citation');
  assert.ok(requeued.history.some((h) => h.stage === 'requeued' && /cleared stale plan\/implement state/.test(h.detail || '')));
});

test('rejectRetryCheck exhausts a non-adhoc pre-implement block at the retry cap without escalating to needs-clarification', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedStage: 'pre-implement',
    blockedReason: 'plan cites missing-file target(s): src/does-not-exist.js',
    localRejectCount: 2,
  });
  const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'non-adhoc exhausted task stays in blocked/');
  const stayed = JSON.parse(fs.readFileSync(path.join(blockedDir, 'task-1.json'), 'utf8'));
  assert.ok(stayed.history.some((h) => h.stage === 'exhausted'));
});

// 2026-09-17: blockedStage:'draft' -- stamped directly by scripts/local-worker.sh (bash),
// not any src/*.js file, so it was missed by the earlier pre-critique audit too (which only
// grepped src/*.js). Same "invisible to this whole sweep" shape as pre-critique, but from a
// different half of the codebase. See isDraftFailureBlock's own header.

test('isDraftFailureBlock / isStructurallyOversizedDraftFailure recognize blockedStage:draft and the oversized reason text', () => {
  assert.equal(isDraftFailureBlock({ blockedStage: 'draft' }), true);
  assert.equal(isDraftFailureBlock({ blockedStage: 'review' }), false);
  assert.equal(isStructurallyOversizedDraftFailure({ blockedStage: 'draft', blockedReason: 'STRUCTURALLY OVERSIZED: ran out of turns twice' }), true);
  assert.equal(isStructurallyOversizedDraftFailure({ blockedStage: 'draft', blockedReason: 'draft call failed 5 times in a row' }), false);
  assert.equal(isStructurallyOversizedDraftFailure({ blockedStage: 'review', blockedReason: 'STRUCTURALLY OVERSIZED' }), false);
  assert.equal(isStructurallyOversizedDraftFailure({ blockedStage: 'draft', blockedReason: 'structurally oversized, lowercase' }), true);
  assert.equal(isStructurallyOversizedDraftFailure({ blockedStage: 'draft' }), false);
  assert.equal(isStructurallyOversizedDraftFailure({ blockedStage: 'draft', blockedReason: 'OVERSIZED without the required phrase' }), false);
  assert.equal(isStructurallyOversizedDraftFailure({ blockedStage: 'implement', blockedReason: 'STRUCTURALLY OVERSIZED' }), false);
});

test('rejectRetryCheck escalates a structurally-oversized draft failure straight to needs-clarification, never blind-retrying it', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedStage: 'draft',
    blockedReason: 'STRUCTURALLY OVERSIZED: draft call ran out of turns twice in a row on the very first attempt',
    localRejectCount: 0,
  });
  const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')));
  assert.ok(fs.existsSync(path.join(needsClarificationDir, 'task-1.json')));
  const escalated = JSON.parse(fs.readFileSync(path.join(needsClarificationDir, 'task-1.json'), 'utf8'));
  assert.equal(escalated.needsClarification.reason, 'design-decision');
  assert.match(escalated.needsClarification.openQuestions, /ran out of turns twice/);
  assert.ok(escalated.history.some((h) => h.stage === 'needs-clarification' && /structurally-oversized/.test(h.detail || '')));
});

test('rejectRetryCheck parks a structurally-oversized draft failure when escalation is declined (no needs-clarification dir), never redrafting it', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedStage: 'draft',
    blockedReason: 'STRUCTURALLY OVERSIZED: ran out of turns twice in a row on the very first attempt',
    localRejectCount: 0,
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 1);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'oversized task stays parked in blocked/');
  assert.ok(!fs.existsSync(path.join(pendingDir, 'task-1.json')), 'oversized task must not be redrafted into pending/');
});

test('rejectRetryCheck treats an OVERSIZED string on a non-draft task exactly like a generic block (guard does not fire)', () => {
  const run = (reason) => {
    const { blockedDir, pendingDir } = setupDirs();
    writeBlockedTask(blockedDir, 'task-1', { blockedStage: 'review', blockedReason: reason, localRejectCount: 0 });
    const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
    return { summary, requeued: fs.existsSync(path.join(pendingDir, 'task-1.json')) };
  };
  const oversized = run('STRUCTURALLY OVERSIZED: ran out of turns twice in a row');
  const generic = run('review rejected the draft: missing test coverage');
  assert.deepEqual(oversized, generic);
});

test('rejectRetryCheck blind-retries a generic (non-oversized) draft-call failure under the retry cap', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedStage: 'draft',
    blockedReason: 'draft call failed 5 times in a row (most recent: connection reset) -- giving up rather than retrying every tick forever',
    localRejectCount: 0,
    planResponse: '# Plan\n1. Do the thing.',
    implementResponse: 'partial garbage from a crashed call',
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(pendingDir, 'task-1.json')));
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')));
  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.localRejectCount, 1);
  assert.equal(requeued.planResponse, undefined, 'stale plan must not survive a draft-call-failure requeue');
  assert.equal(requeued.implementResponse, undefined, 'stale implement response must not survive a draft-call-failure requeue');
  assert.ok(requeued.priorRejectionFeedback.some((f) => /failed outright/.test(f)));
  assert.ok(requeued.history.some((h) => h.stage === 'requeued' && /draft-call failure/.test(h.detail || '')));
});

test('rejectRetryCheck exhausts a non-adhoc generic draft-call failure at the retry cap without escalating', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedStage: 'draft',
    blockedReason: 'draft call failed 5 times in a row -- giving up rather than retrying every tick forever',
    localRejectCount: 2,
  });
  const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'non-adhoc exhausted task stays in blocked/');
  assert.ok(!fs.existsSync(path.join(needsClarificationDir, 'task-1.json')));
});

// 2026-09-17: blockedStage:'plan' -- local-draft.js's plan-pass degenerate check used
// to set NO blockedStage at all (nor flip task.status off 'pending'), so it was
// invisible to every check in this file. See isPlanDegenerateBlock's own header.

test('isPlanDegenerateBlock recognizes blockedStage:plan', () => {
  assert.equal(isPlanDegenerateBlock({ blockedStage: 'plan' }), true);
  assert.equal(isPlanDegenerateBlock({ blockedStage: 'draft' }), false);
  assert.equal(isPlanDegenerateBlock({}), false);
});

test('rejectRetryCheck requeues a plan-degenerate block under the retry cap, even though task.status was left at pending', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    status: 'pending', // local-draft.js's real behavior: never flipped to 'blocked'
    blockedStage: 'plan',
    blockedReason: 'Plan pass degenerate: truncated',
    localRejectCount: 0,
    planResponse: 'a truncated, unusable plan',
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(pendingDir, 'task-1.json')));
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')));
  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.localRejectCount, 1);
  assert.equal(requeued.planResponse, undefined, 'stale degenerate plan must not survive the requeue');
  assert.ok(requeued.priorRejectionFeedback.some((f) => /degenerate/.test(f)));
  assert.ok(requeued.history.some((h) => h.stage === 'requeued' && /plan-pass degenerate/.test(h.detail || '')));
});

test('rejectRetryCheck: a plan-degenerate block records the lane it happened on in avoidLanes when two lanes exist', () => {
  const lanes = require('./lanes.js');
  const prev = { url: process.env.AGENT_MANAGER_P40_OLLAMA_URL, model: process.env.AGENT_MANAGER_P40_MODEL };
  process.env.AGENT_MANAGER_P40_OLLAMA_URL = 'http://192.0.2.1:11434';
  process.env.AGENT_MANAGER_P40_MODEL = 'qwen-p40-test';
  try {
    assert.ok(lanes.getLanes().length >= 2, 'precondition: the P40 env creates a second lane');
    const { blockedDir, pendingDir } = setupDirs();
    writeBlockedTask(blockedDir, 'task-lane', {
      status: 'pending', blockedStage: 'plan', blockedReason: 'Plan pass degenerate: truncated', localRejectCount: 0,
      planResponse: 'a truncated, unusable plan',
      draftAttempts: [{ outcome: 'blocked', lane: 'worker-p40', finishedAt: new Date().toISOString() }],
    });
    rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
    const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-lane.json'), 'utf8'));
    assert.deepEqual(requeued.avoidLanes, ['worker-p40']);
    assert.ok(requeued.history.some((h) => h.stage === 'lane-avoided' && /worker-p40/.test(h.detail || '')));
  } finally {
    for (const [k, v] of [['AGENT_MANAGER_P40_OLLAMA_URL', prev.url], ['AGENT_MANAGER_P40_MODEL', prev.model]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('rejectRetryCheck: a plan-degenerate block does NOT record avoidLanes on a single-lane setup', () => {
  const prev = { url: process.env.AGENT_MANAGER_P40_OLLAMA_URL, model: process.env.AGENT_MANAGER_P40_MODEL };
  delete process.env.AGENT_MANAGER_P40_OLLAMA_URL;
  delete process.env.AGENT_MANAGER_P40_MODEL;
  try {
    const { blockedDir, pendingDir } = setupDirs();
    writeBlockedTask(blockedDir, 'task-single', {
      status: 'pending', blockedStage: 'plan', blockedReason: 'Plan pass degenerate: truncated', localRejectCount: 0,
      draftAttempts: [{ outcome: 'blocked', lane: 'worker-3090', finishedAt: new Date().toISOString() }],
    });
    rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
    const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-single.json'), 'utf8'));
    assert.equal(requeued.avoidLanes, undefined);
  } finally {
    for (const [k, v] of [['AGENT_MANAGER_P40_OLLAMA_URL', prev.url], ['AGENT_MANAGER_P40_MODEL', prev.model]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// 2026-12-17: the plan-pass-degenerate classifier rule (HUB0822, 2026-11-22) marks a degenerate plan non-retryable, so wherever a needs-clarification folder is
// given the record is escalated at once as plan-quality, at any retry count. The stay-in-blocked case this test was written for (2026-09-17) now only holds with no
// needs-clarification folder; the first test below is that case and the second is what the sweep does with a folder.
test('rejectRetryCheck exhausts a non-adhoc plan-degenerate block at the retry cap and leaves it in blocked/ when no needs-clarification folder is given', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    status: 'pending',
    blockedStage: 'plan',
    blockedReason: 'Plan pass degenerate: truncated',
    localRejectCount: 2,
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'with no needs-clarification folder the exhausted task stays in blocked/');
  assert.ok(!fs.existsSync(path.join(pendingDir, 'task-1.json')));
});

test('rejectRetryCheck escalates a plan-degenerate block to needs-clarification as plan-quality at once, whatever its retry count', () => {
  for (const count of [0, 2]) {
    const { blockedDir, pendingDir } = setupDirs();
    writeBlockedTask(blockedDir, 'task-1', {
      status: 'pending',
      blockedStage: 'plan',
      blockedReason: 'Plan pass degenerate: truncated',
      localRejectCount: count,
    });
    const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
    fs.mkdirSync(needsClarificationDir, { recursive: true });

    const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

    assert.equal(summary.exhausted, 1, `count ${count}`);
    assert.equal(summary.requeued, 0, `count ${count}`);
    assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')), `count ${count}: left blocked/`);
    assert.ok(!fs.existsSync(path.join(pendingDir, 'task-1.json')), `count ${count}: not requeued`);
    const moved = JSON.parse(fs.readFileSync(path.join(needsClarificationDir, 'task-1.json'), 'utf8'));
    assert.equal(moved.needsClarification.reason, 'plan-quality', `count ${count}`);
  }
});

test('rejectRetryCheck gives a degenerate plan to the larger lane it was just escalated to, and escalates when that lane fails too', () => {
  const block = [{ stage: 'blocked', at: '2026-12-30T17:54:56Z' }, { stage: 'draft-attempt', at: '2026-12-30T17:54:56Z' }];
  const up = { stage: 'lane-escalated', at: '2026-12-30T17:54:56Z' };
  for (const [label, history, requeued] of [['just escalated', [...block, up], 1], ['no larger lane left', [...block, up, ...block], 0]]) {
    const { blockedDir, pendingDir } = setupDirs();
    writeBlockedTask(blockedDir, 'task-1', { status: 'pending', blockedStage: 'plan', blockedReason: 'Plan pass degenerate: truncated', localRejectCount: 0, avoidLanes: ['worker-a'], history });
    const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
    fs.mkdirSync(needsClarificationDir, { recursive: true });
    const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });
    assert.equal(summary.requeued, requeued, label);
    assert.equal(summary.exhausted, 1 - requeued, label);
  }
});

// 2026-09-17: every escalation site here used to check "has this task EVER, in its
// whole lifetime, carried a needs-clarification stage" -- correct the first time, but
// permanently wrong once a task is legitimately re-admitted and exhausts AGAIN. Root-
// caused live against the real blocked/ backlog: dozens of tasks stuck in exactly this
// shape. See alreadyEscalatedSinceLastReadmission's own header.

test('alreadyEscalatedSinceLastReadmission: false when a task has never been escalated', () => {
  assert.equal(alreadyEscalatedSinceLastReadmission({ history: [{ stage: 'created' }, { stage: 'draft-started' }] }), false);
  assert.equal(alreadyEscalatedSinceLastReadmission({ history: [] }), false);
  assert.equal(alreadyEscalatedSinceLastReadmission({}), false);
});

test('alreadyEscalatedSinceLastReadmission: true right after an escalation, with nothing since proving a fresh cycle began', () => {
  const task = { history: [
    { stage: 'created' }, { stage: 'exhausted' }, { stage: 'needs-clarification' },
  ] };
  assert.equal(alreadyEscalatedSinceLastReadmission(task), true);
});

test('alreadyEscalatedSinceLastReadmission: false once a fresh draft-started cycle began AFTER the escalation -- eligible to escalate again', () => {
  const task = { history: [
    { stage: 'created' }, { stage: 'exhausted' }, { stage: 'needs-clarification' },
    { stage: 'requeued', detail: 'needs-clarification-triage: requeued for a fresh attempt' },
    { stage: 'draft-started' }, { stage: 'plan-done' }, { stage: 'blocked' },
  ] };
  assert.equal(alreadyEscalatedSinceLastReadmission(task), false, 'a draft-started cycle after the escalation proves this is a NEW exhaustion, not the old one');
});

test('alreadyEscalatedSinceLastReadmission: only the MOST RECENT escalation matters, even with an older one further back', () => {
  const task = { history: [
    { stage: 'needs-clarification' }, // escalation #1, long ago
    { stage: 'draft-started' }, { stage: 'blocked' }, // re-admitted, fresh cycle
    { stage: 'needs-clarification' }, // escalation #2, current -- nothing after it
  ] };
  assert.equal(alreadyEscalatedSinceLastReadmission(task), true, 'the SECOND escalation has nothing after it -- correctly still "already escalated"');
});

test('rejectRetryCheck re-escalates an adhoc task that exhausted a SECOND time after being legitimately re-admitted from needs-clarification', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    domain: 'adhoc', source: 'manual',
    localRejectCount: 2,
    history: [
      { stage: 'created' },
      { stage: 'exhausted', detail: '2/2 retries used' },
      { stage: 'needs-clarification', detail: 'escalated to a human after exhausting redraft retries' },
      { stage: 'requeued', detail: 'needs-clarification-triage: requeued for a fresh attempt' },
      { stage: 'draft-started' },
      { stage: 'blocked' },
    ],
  });
  const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')), 'must move OUT of blocked/ this time -- not silently stay forever');
  assert.ok(fs.existsSync(path.join(needsClarificationDir, 'task-1.json')), 'the SECOND exhaustion must reach a human -- the bug was refusing to re-escalate here');
});

// --- "Invalid premise:" blocks are visible to the sweep whatever their blockedStage ----------
// 2026-09-18 (AC-13 / AC-133): local-draft.js's premiseCheck hook stamps blockedReason
// "Invalid premise: ..." with NO blockedStage at all, and a model-fallback verdict can arrive
// alongside reviewInconclusive:true. The sweep's entry gate is an allow-list of blockedStage
// values, so both shapes were invisible to it -- permanently parked in blocked/ with no
// readmit and no escalation. Once the check that produced the verdict is fixed (full-file
// verification, candidate-premise-check.js), these must get their one clean-slate readmit,
// and a repeat must escalate rather than stay invisible again.

const INVALID_PREMISE = 'Invalid premise: candidate cites `arch_discovery` in python/dashboard/app.py, but that name does not appear anywhere in the real fetched content of python/dashboard/app.py';

function setupDirsWithNc() {
  const d = setupDirs();
  const needsClarificationDir = path.join(d.root, 'queue', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });
  return { ...d, needsClarificationDir };
}

test('rejectRetryCheck re-admits a stage-less "Invalid premise:" block once, with a clean slate (AC-13 shape)', () => {
  const { blockedDir, pendingDir, needsClarificationDir } = setupDirsWithNc();
  writeBlockedTask(blockedDir, 'ac-13', { blockedStage: undefined, blockedReason: INVALID_PREMISE, source: 'arch_import_review' });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(pendingDir, 'ac-13.json')), 'requeued to pending');
  assert.ok(!fs.existsSync(path.join(blockedDir, 'ac-13.json')));
  const t = JSON.parse(fs.readFileSync(path.join(pendingDir, 'ac-13.json'), 'utf8'));
  assert.equal(t.premiseReadmitCount, 1, 'the one-shot guard is stamped');
  assert.equal(t.blockedReason, undefined, 'stale block cleared');
});

test('rejectRetryCheck re-admits an "Invalid premise:" block that also carries reviewInconclusive (AC-133 shape)', () => {
  const { blockedDir, pendingDir, needsClarificationDir } = setupDirsWithNc();
  writeBlockedTask(blockedDir, 'ac-133', { blockedStage: 'review', reviewInconclusive: true, blockedReason: INVALID_PREMISE });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(pendingDir, 'ac-133.json')));
});

// 2026-09-22, root-caused live via the REAL pipeline-forensics-fix-ac-133 (not the test
// fixture above, which shares its name by coincidence of the AC number): the clean-slate
// readmit above strips blockedReason/blockedStage/premiseReadmitCount etc but historically
// left `reviewInconclusive` sitting on the task -- a leftover from the *first* block (the
// one that just got readmitted), not describing whatever block comes next. If the very
// next draft attempt then earns a completely different, genuine two-vote review REJECT,
// the stale flag made isReviewRejection() misread it as the same stochastic gate flake and
// the task fell through every branch of the sweep's entry gate -- invisible forever, with
// a real rejection reason on record and no route to a redraft or an escalation.
test('rejectRetryCheck clears the stale reviewInconclusive flag on an invalid-premise readmit, so a LATER genuine review rejection is not silently swallowed', () => {
  const { blockedDir, pendingDir, needsClarificationDir } = setupDirsWithNc();
  writeBlockedTask(blockedDir, 'ac-133-real', { blockedStage: 'review', reviewInconclusive: true, blockedReason: INVALID_PREMISE });

  // Tick 1: the stale-premise block gets its one clean-slate readmit.
  const first = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });
  assert.equal(first.requeued, 1);
  const readmitted = JSON.parse(fs.readFileSync(path.join(pendingDir, 'ac-133-real.json'), 'utf8'));
  assert.equal(readmitted.reviewInconclusive, undefined, 'the flag from the readmitted block must not survive into the fresh attempt');

  // Simulate the next draft attempt landing a genuine, unrelated review-stage REJECT.
  readmitted.blockedStage = 'review';
  readmitted.blockedReason = 'REJECT: the implement draft is a meta-commentary refusal, not a code change.';
  readmitted.localVotes = [{ verdict: 'REJECT' }, { verdict: 'REJECT' }];
  fs.unlinkSync(path.join(pendingDir, 'ac-133-real.json'));
  fs.writeFileSync(path.join(blockedDir, 'ac-133-real.json'), JSON.stringify(readmitted, null, 2));

  // Tick 2: this must be treated as a normal review rejection (requeued for a blind
  // redraft under the cap), not silently skipped.
  const second = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });
  assert.equal(second.requeued, 1, 'a genuine review rejection after an invalid-premise readmit must still be visible to the sweep');
  assert.ok(fs.existsSync(path.join(pendingDir, 'ac-133-real.json')));
});

test('rejectRetryCheck escalates a stage-less "Invalid premise:" block that already used its readmit', () => {
  const { blockedDir, pendingDir, needsClarificationDir } = setupDirsWithNc();
  writeBlockedTask(blockedDir, 'ac-13', { blockedStage: undefined, blockedReason: INVALID_PREMISE, premiseReadmitCount: 1 });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(!fs.existsSync(path.join(blockedDir, 'ac-13.json')), 'no longer parked in blocked/');
  const t = JSON.parse(fs.readFileSync(path.join(needsClarificationDir, 'ac-13.json'), 'utf8'));
  assert.equal(t.needsClarification.reason, 'invalid-premise');
});

test('rejectRetryCheck does not touch a stage-less block whose reason is NOT an invalid-premise verdict', () => {
  const { blockedDir, pendingDir, needsClarificationDir } = setupDirsWithNc();
  writeBlockedTask(blockedDir, 'manual-hold', { blockedStage: undefined, blockedReason: 'held by an operator to break a crash loop' });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'manual-hold.json')));
});

test('rejectRetryCheck does not readmit a non-review block just because an OLD rejection note mentioned an invalid premise', () => {
  const { blockedDir, pendingDir, needsClarificationDir } = setupDirsWithNc();
  writeBlockedTask(blockedDir, 'apply-1', {
    blockedStage: 'apply', blockedReason: 'find string not found in src/x.js',
    priorRejectionFeedback: ['Invalid premise: something an earlier attempt said'],
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'apply-1.json')));
});

// 2026-09-21: blockedStage:'implement' -- local-draft.js's implement-pass degenerate block used to set NO blockedStage (function-length-fix-ac-34 sat a day in blocked/).
test('isImplementDegenerateBlock recognizes blockedStage:implement only', () => {
  assert.equal(isImplementDegenerateBlock({ blockedStage: 'implement' }), true);
  assert.equal(isImplementDegenerateBlock({ blockedStage: 'plan' }), false);
  assert.equal(isImplementDegenerateBlock({ blockedStage: 'draft' }), false);
  assert.equal(isImplementDegenerateBlock({}), false);
});

test('rejectRetryCheck requeues an implement-degenerate block under the cap: keeps the good plan, drops the unusable implement output', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    status: 'pending', // never flipped to 'blocked' by local-draft.js
    blockedStage: 'implement',
    blockedReason: 'Implement pass degenerate: empty',
    localRejectCount: 0,
    planResponse: 'a complete, usable plan',
    implementResponse: '',
  });
  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(pendingDir, 'task-1.json')));
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')));
  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.localRejectCount, 1);
  assert.equal(requeued.planResponse, 'a complete, usable plan', 'the plan completed: it is kept');
  assert.equal(requeued.implementResponse, undefined);
  assert.ok(requeued.history.some((h) => h.stage === 'requeued' && /implement-pass degenerate/.test(h.detail || '')));
});

test('rejectRetryCheck exhausts a non-adhoc implement-degenerate block at the retry cap and leaves it in blocked/', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { status: 'pending', blockedStage: 'implement', blockedReason: 'Implement pass degenerate: empty', localRejectCount: 2 });
  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
  assert.equal(summary.exhausted, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')));
});

// 2026-09-21: a fetched file that is CONTEXT only (not a declared edit target) must not park a task whose real target anchored fine (function-length-fix-ac-24).
test('hasUnreliableGrounding ignores a context-only file with anchorConfidence:none but still flags a declared one', () => {
  const t = (files) => ({ promptContext: { fetchedFiles: files } });
  assert.equal(hasUnreliableGrounding(t([{ path: 'src/a.js', anchorConfidence: 'strong' }, { path: 'app.py', context: true, anchorConfidence: 'none' }])), false);
  assert.equal(hasUnreliableGrounding(t([{ path: 'src/a.js', anchorConfidence: 'none' }, { path: 'app.py', context: true, anchorConfidence: 'strong' }])), true);
});

// 2026-09-22: deterministic (non-stochastic) degenerate-plan block at the SECOND-to-last
// retry. The cap is localRejectCount 2 (see the exhaustion test above), so a 'plan'-stage
// degenerate block sitting at localRejectCount 1 still has exactly ONE blind redraft
// left: it must be requeued and bump the counter to the cap -- not silently treated as
// already exhausted. Mirrors the existing deterministic-block tests, one counter step later.
test('rejectRetryCheck requeues a plan-degenerate block at localRejectCount 1 (one retry left), bumping the counter to the cap', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-cap-1', {
    status: 'pending', // local-draft.js's real behavior: never flipped to 'blocked'
    blockedStage: 'plan',
    blockedReason: 'Plan pass degenerate: truncated',
    localRejectCount: 1,
    planResponse: 'another truncated, unusable plan',
  });

  const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0, 'localRejectCount 1 is UNDER the cap of 2: one redraft still available');
  assert.ok(fs.existsSync(path.join(pendingDir, 'task-cap-1.json')), 'requeued to pending');
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-cap-1.json')));
  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-cap-1.json'), 'utf8'));
  assert.equal(requeued.localRejectCount, 2);
  assert.equal(requeued.planResponse, undefined, 'the stale degenerate plan must not survive the requeue');
  assert.ok(requeued.priorRejectionFeedback.some((f) => /degenerate/.test(f)), 'the degenerate reason is carried as prior feedback for the next redraft');
});

// --- stale-premise gate false positive (2026-10-07): "sub-task premise may be stale" blocked
// hub sub-tasks whose cited file exists under a monorepo sub-root (HUB0007-02, HUB0008-01,
// HUB0012-02 on TaxHarvest). Nothing re-admitted them: no blockedStage, no needsClarification, so
// every gate here skipped them. Re-admitted clean-slate exactly once when the gate no longer fires. ---

const STALE_PREMISE_REASON = "sub-task premise may be stale: This sub-task's premise may be stale (filed by an internal decompose, then the codebase moved on): cites `src/routes/x.js`, but that file does not exist in the repo.";

function staleMonorepo(files) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-premise-repo-'));
  for (const [rel, lines] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Array.from({ length: lines }, (_, i) => `// ${i + 1}`).join('\n'));
  }
  return repo;
}

function stalePremiseTask(extra = {}) {
  return {
    id: 'HUB0007-02-reduce-handler', domain: 'adhoc', source: 'manual', status: 'pending',
    title: 'HUB0007 · 2/2 · Reduce handler',
    promptContext: { decomposedFrom: 'parent-1', rawText: 'In src/routes/x.js near line 120, reduce the handler.' },
    blockedReason: STALE_PREMISE_REASON,
    localRejectCount: 1, priorRejectionFeedback: ['an earlier note'],
    history: [{ stage: 'blocked', at: '2026-10-05T01:31:00Z', detail: STALE_PREMISE_REASON }],
    ...extra,
  };
}

test('a stale-premise block whose cited file really exists under a sub-root is re-admitted once, clean slate', () => {
  const d = setupAdhocDirs();
  const repoRoot = staleMonorepo({ 'sub/backend/src/routes/x.js': 400 });
  fs.writeFileSync(path.join(d.blockedDir, 'stale-1.json'), JSON.stringify(stalePremiseTask()));

  const summary = rejectRetryCheck({ ...d, repoRoot, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'stale-1.json')), 'back in queue/adhoc/');
  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'stale-1.json')));
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'stale-1.json'), 'utf8'));
  assert.equal(out.blockedReason, undefined, 'the gate\'s false verdict is cleared');
  assert.equal(out.localRejectCount, undefined, 'retry budget reset');
  assert.equal(out.priorRejectionFeedback, undefined);
  assert.equal(out.stalePremiseReadmitted, true, 'stamped so it happens at most once');
  assert.equal(out.status, 'pending');
  assert.ok(out.history.some((h) => h.stage === 'requeued' && /stale-premise verdict/.test(h.detail)));
});

test('a stale-premise block that STILL holds (the file really is missing) is left alone', () => {
  const d = setupAdhocDirs();
  const repoRoot = staleMonorepo({ 'sub/backend/src/routes/other.js': 400 });
  fs.writeFileSync(path.join(d.blockedDir, 'stale-2.json'), JSON.stringify(stalePremiseTask({ id: 'stale-2' })));

  const summary = rejectRetryCheck({ ...d, repoRoot, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'stale-2.json')), 'still parked in blocked/');
  assert.ok(!fs.existsSync(path.join(d.adhocDir, 'stale-2.json')));
});

test('the stale-premise re-admission fires at most once (stalePremiseReadmitted stamp)', () => {
  const d = setupAdhocDirs();
  const repoRoot = staleMonorepo({ 'sub/backend/src/routes/x.js': 400 });
  fs.writeFileSync(path.join(d.blockedDir, 'stale-3.json'), JSON.stringify(stalePremiseTask({ id: 'stale-3', stalePremiseReadmitted: true })));

  const summary = rejectRetryCheck({ ...d, repoRoot, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0, 'not re-admitted a second time');
  assert.ok(!fs.existsSync(path.join(d.adhocDir, 'stale-3.json')));
});

test('a block with any OTHER reason is never treated as a stale-premise re-admission', () => {
  const d = setupAdhocDirs();
  const repoRoot = staleMonorepo({ 'sub/backend/src/routes/x.js': 400 });
  fs.writeFileSync(path.join(d.blockedDir, 'stale-4.json'), JSON.stringify(stalePremiseTask({ id: 'stale-4', blockedReason: 'task requires something else entirely' })));

  const summary = rejectRetryCheck({ ...d, repoRoot, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'stale-4.json')));
});

test('stalePremiseGateNoLongerFires answers false without a repoRoot or when detection throws', () => {
  const { stalePremiseGateNoLongerFires } = require('./lib/reject-retry-check.js');
  assert.equal(stalePremiseGateNoLongerFires(stalePremiseTask(), {}), false, 'no repoRoot -> never re-admit on doubt');
  assert.equal(stalePremiseGateNoLongerFires(stalePremiseTask(), { repoRoot: '/r', detectFn: () => { throw new Error('boom'); } }), false);
  assert.equal(stalePremiseGateNoLongerFires(stalePremiseTask(), { repoRoot: '/r', detectFn: () => null }), true);
  assert.equal(stalePremiseGateNoLongerFires(stalePremiseTask(), { repoRoot: '/r', detectFn: () => ({ stale: true }) }), false);
});


// --- external-dependency gate false positive (2026-10-07, class B): "task requires external-state
// operation" blocked ordinary code edits on credential/network words in prose or code spans. No
// blockedStage / needsClarification, so nothing re-admitted them. One clean-slate re-admit when the
// gate no longer blocks; a genuine hard-marker block is left alone. ---

const EXT_REASON = (label) => `task requires external-state operation (${label}) that the local sandbox cannot perform -- needs a human to provision the resource first.`;

function extDepTask(extra = {}) {
  return {
    id: 'ext-1', domain: 'adhoc', source: 'manual', status: 'blocked',
    title: 'Fix ensureDriveToken',
    promptContext: { rawText: 'In `credential.idToken` handling the `access_token` variable is stale.' },
    blockedReason: EXT_REASON('credentials/API keys/tokens/secrets'),
    localRejectCount: 1, priorRejectionFeedback: ['an earlier note'],
    history: [{ stage: 'blocked', at: '2026-10-07T01:00:00Z', detail: 'external-state' }],
    ...extra,
  };
}

test('an external-dependency block the fixed gate no longer produces is re-admitted once, clean slate', () => {
  const d = setupAdhocDirs();
  fs.writeFileSync(path.join(d.blockedDir, 'ext-1.json'), JSON.stringify(extDepTask()));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(d.adhocDir, 'ext-1.json')));
  const out = JSON.parse(fs.readFileSync(path.join(d.adhocDir, 'ext-1.json'), 'utf8'));
  assert.equal(out.blockedReason, undefined);
  assert.equal(out.localRejectCount, undefined);
  assert.equal(out.externalDepReadmitted, true);
  assert.equal(out.status, 'pending');
  assert.ok(out.history.some((h) => h.stage === 'requeued' && /external-dependency gate/.test(h.detail)));
});

test('a genuine hard-marker external-dependency block is NOT re-admitted', () => {
  const d = setupAdhocDirs();
  fs.writeFileSync(path.join(d.blockedDir, 'ext-2.json'), JSON.stringify(extDepTask({ id: 'ext-2', title: 'Create a new repo for the plugin', promptContext: { rawText: 'we need a fresh repo' }, blockedReason: EXT_REASON('creating a new repo') })));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(d.blockedDir, 'ext-2.json')));
});

test('the external-dependency re-admission fires at most once (externalDepReadmitted stamp)', () => {
  const d = setupAdhocDirs();
  fs.writeFileSync(path.join(d.blockedDir, 'ext-3.json'), JSON.stringify(extDepTask({ id: 'ext-3', externalDepReadmitted: true })));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 0);
});

test('a soft-marker external-dependency block is re-admitted in the default advisory mode but NOT while block mode still blocks it', () => {
  const soft = (id) => extDepTask({ id, title: 'Add the API key to config', promptContext: { rawText: 'add the API key to config' } });
  const prev = process.env.AGENT_MANAGER_EXTERNAL_DEP_MODE;
  try {
    process.env.AGENT_MANAGER_EXTERNAL_DEP_MODE = 'block';
    let d = setupAdhocDirs();
    fs.writeFileSync(path.join(d.blockedDir, 'ext-4.json'), JSON.stringify(soft('ext-4')));
    assert.equal(rejectRetryCheck({ ...d, recordModelOutcome: () => {} }).requeued, 0, 'block mode still blocks a soft marker: not re-admitted');
    assert.ok(fs.existsSync(path.join(d.blockedDir, 'ext-4.json')));
    delete process.env.AGENT_MANAGER_EXTERNAL_DEP_MODE;
    d = setupAdhocDirs();
    fs.writeFileSync(path.join(d.blockedDir, 'ext-5.json'), JSON.stringify(soft('ext-5')));
    assert.equal(rejectRetryCheck({ ...d, recordModelOutcome: () => {} }).requeued, 1, 'advisory mode no longer blocks it: re-admitted once');
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_EXTERNAL_DEP_MODE; else process.env.AGENT_MANAGER_EXTERNAL_DEP_MODE = prev;
  }
});

// --- one-child candidate split (2026-10-07, class C): blocked BEFORE the in-draft retry existed -> re-admitted once so the retry runs ---
const SPLIT_REASON = 'Implement pass said mode "split" but only 1 of 1 proposed sub-candidate(s) had a real title/problem/solution -- at least 2 well-formed sub-candidates are required';
function splitTask(extra = {}) {
  return { id: 'sp-1', domain: 'default', source: 'arch_review', status: 'pending', title: 'AC-180', promptContext: { candidateId: 'AC-180' }, blockedReason: SPLIT_REASON, localRejectCount: 1, history: [{ stage: 'blocked', at: '2026-10-06T22:07:27Z', detail: SPLIT_REASON }], ...extra };
}

test('a too-few-sub-candidates split block from before the retry existed is re-admitted once, clean slate', () => {
  const d = setupAdhocDirs();
  fs.writeFileSync(path.join(d.blockedDir, 'sp-1.json'), JSON.stringify(splitTask()));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 1);
  const dest = ['pendingDir', 'adhocDir'].map((k) => path.join(d[k], 'sp-1.json')).find((f) => fs.existsSync(f));
  assert.ok(dest, 'back in a live queue dir');
  const out = JSON.parse(fs.readFileSync(dest, 'utf8'));
  assert.equal(out.blockedReason, undefined);
  assert.equal(out.localRejectCount, undefined);
  assert.equal(out.splitTooFewReadmitted, true);
  assert.equal(out.splitTooFewRetried, undefined, 'the draft retry flag is left unset so the draft gets its retry');
  assert.ok(out.history.some((h) => h.stage === 'requeued' && /fewer than 2 usable sub-candidates/.test(h.detail)));
});

test('a too-few split block is NOT re-admitted when the draft retry already ran, or when it was already re-admitted once', () => {
  for (const [id, extra] of [['sp-2', { splitTooFewRetried: true }], ['sp-3', { splitTooFewReadmitted: true }]]) {
    const d = setupAdhocDirs();
    fs.writeFileSync(path.join(d.blockedDir, `${id}.json`), JSON.stringify(splitTask({ id, ...extra })));
    assert.equal(rejectRetryCheck({ ...d, recordModelOutcome: () => {} }).requeued, 0, id);
    assert.ok(fs.existsSync(path.join(d.blockedDir, `${id}.json`)));
  }
});

test('rejectRetryCheck: a plan-degenerate block on the BIGGEST lane records no avoidLanes and files one deterministic systemic side finding', () => {
  const lanes = [
    { id: 'worker-3090', model: 'qwen3.8:27b-q4_K_M', tier: 27, taskClasses: null },
    { id: 'worker-rx580', model: 'qwen3-vl:8b-instruct', tier: 8, taskClasses: ['brain_dump_sort'] },
  ];
  const { root, blockedDir, pendingDir } = setupDirs();
  for (const id of ['top-a', 'top-b']) {
    writeBlockedTask(blockedDir, id, {
      status: 'pending', blockedStage: 'plan', blockedReason: 'Plan pass degenerate: truncated', localRejectCount: 0,
      planResponse: 'a truncated, unusable plan',
      draftAttempts: [{ outcome: 'blocked', lane: 'worker-3090', finishedAt: new Date().toISOString() }],
    });
  }
  rejectRetryCheck({ blockedDir, pendingDir, pipelineDir: root, lanes, recordModelOutcome: () => {} });
  const a = JSON.parse(fs.readFileSync(path.join(pendingDir, 'top-a.json'), 'utf8'));
  assert.equal(a.avoidLanes, undefined, 'the biggest lane must never be recorded');
  assert.ok(a.history.some((h) => h.stage === 'advisory' && /filed a systemic side finding/.test(h.detail || '')));
  assert.ok(!a.history.some((h) => h.stage === 'lane-avoided'));
  const inbox = path.join(root, 'queue', 'side-findings-inbox');
  const files = fs.readdirSync(inbox).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 2, 'one inbox entry per blocked task...');
  const recs = files.map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
  assert.equal(recs[0].title, recs[1].title, '...with identical text, so the side-finding sweep merges them into one entry');
  assert.equal(recs[0].body, recs[1].body);
  assert.deepEqual(recs.map((r) => r.taskId).sort(), ['top-a', 'top-b'], 'the task id lives in the metadata, not the text');
  assert.equal(recs[0].source, 'lane_avoidance');
});

test('rejectRetryCheck: the same block on a lower-tier lane records avoidLanes and files no side finding', () => {
  const lanes = [
    { id: 'worker-3090', model: 'qwen3.8:27b-q4_K_M', tier: 27, taskClasses: null },
    { id: 'worker-rx580', model: 'qwen3-vl:8b-instruct', tier: 8, taskClasses: ['brain_dump_sort'] },
  ];
  const { root, blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'low-a', {
    status: 'pending', blockedStage: 'plan', blockedReason: 'Plan pass degenerate: truncated', localRejectCount: 0,
    draftAttempts: [{ outcome: 'blocked', lane: 'worker-rx580', finishedAt: new Date().toISOString() }],
  });
  rejectRetryCheck({ blockedDir, pendingDir, pipelineDir: root, lanes, recordModelOutcome: () => {} });
  const a = JSON.parse(fs.readFileSync(path.join(pendingDir, 'low-a.json'), 'utf8'));
  assert.deepEqual(a.avoidLanes, ['worker-rx580']);
  assert.ok(!fs.existsSync(path.join(root, 'queue', 'side-findings-inbox')) || fs.readdirSync(path.join(root, 'queue', 'side-findings-inbox')).length === 0);
});

// --- HUB0198 1/3: the infra-skip path of stampBrainDumpSortExhausted ----------------
// An infra-attributed draft failure must NOT consume the content sort-attempt budget
// (entry.sortAttempt). It gets its own counter (entry.infraSortAttemptCount) bounded by
// MAX_INFRA_SORT_ATTEMPTS, records an 'infra-skip' sortBudgetEvent, and only marks
// infraSortExhausted once that counter EXCEEDS the cap. isInfraError is stubbed to true
// via a require.cache injection of blocked-task-classifiers.js (the exact predicate
// stampBrainDumpSortExhausted's gate keys on), and the real classifier module is restored
// in t.after so no later test sees the stub.
test('stampBrainDumpSortExhausted: an infra-attributed exhaustion is an infra-skip (sortAttempt untouched, infraSortAttemptCount 1, not exhausted)', (t) => {
  const classifiersPath = require.resolve('./blocked-task-classifiers.js');
  const checkPath = require.resolve('./reject-retry-check.js');

  const realClassifierExports = require(classifiersPath);
  const brainDumpPath = path.join(os.tmpdir(), 'brain-dump.json');

  // A fresh brain dump with one captured entry -- sortAttempt 0, id 'e1'.
  fs.writeFileSync(brainDumpPath, JSON.stringify({ entries: [{ id: 'e1', sortAttempt: 0 }] }));

  // Stub isInfraError -> true. reject-retry-check.js DESTRUCTURES isInfraError at load time
  // (const { isInfraError } = require(...)), so the stub only reaches it after we force that
  // module to re-require: inject the stub, drop the cached module, pull a fresh instance
  // whose gate now consults the stub.
  const stubbed = { ...realClassifierExports, isInfraError: () => true };
  require.cache[classifiersPath].exports = stubbed;
  delete require.cache[checkPath];
  const { stampBrainDumpSortExhausted } = require(checkPath);

  t.after(() => {
    // Restore the real classifier and a real reject-retry-check instance in the cache so no
    // later test sees the stub, and drop the temp brain-dump.json so it does not leak.
    require.cache[classifiersPath].exports = realClassifierExports;
    delete require.cache[checkPath];
    require(checkPath);
    if (fs.existsSync(brainDumpPath)) fs.rmSync(brainDumpPath, { force: true });
  });

  const task = {
    source: 'brain_dump_sort',
    promptContext: { brainDumpEntryId: 'e1' },
    blockedReason: 'ECONNRESET mid-draft',
  };
  stampBrainDumpSortExhausted(task, brainDumpPath);

  const data = JSON.parse(fs.readFileSync(brainDumpPath, 'utf8'));
  const entry = data.entries.find((e) => e && e.id === 'e1');
  assert.ok(entry, 'the brain-dump entry e1 is still present');
  assert.equal(entry.sortAttempt, 0, 'an infra-skip must not consume the content sort-attempt budget');
  assert.equal(entry.infraSortAttemptCount, 1, 'the infra counter advances by exactly one');
  assert.equal(entry.infraSortExhausted, false, 'a single infra-skip must not exhaust the infra budget');
  assert.ok(Array.isArray(data.sortBudgetEvents) && data.sortBudgetEvents.length >= 1, 'a sortBudgetEvents record is written');
  const ev = data.sortBudgetEvents.find((e) => e.entryId === 'e1');
  assert.ok(ev, 'the sortBudgetEvents record names entry id e1');
  assert.equal(ev.action, 'infra-skip');
  assert.equal(ev.category, 'infra-error');
  assert.equal(ev.sortAttemptBefore, 0);
  assert.equal(ev.sortAttemptAfter, 0, 'sortAttempt is unchanged before and after the infra-skip');
});

// --- HUB0198 2/3: the content path of stampBrainDumpSortExhausted ----------------
// When isInfraError is FALSE the failure is a CONTENT failure and it consumes the content
// sort-attempt budget (entry.sortAttempt): each call bumps sortAttempt 0 -> 1 -> 2 -> 3
// (recording a 'content-skip' event), leaving the entry ineligible (sortAttempt >= 3).
// No infra counter (infraSortAttemptCount) and no 'infra-skip' / 'infra-cap-hit'
// sortBudgetEvent may be recorded for it. isInfraError is stubbed to false via a
// require.cache injection of blocked-task-classifiers.js (the exact predicate
// stampBrainDumpSortExhausted's gate keys on), and the real classifier module is
// restored in t.after so no later test sees the stub.
test('stampBrainDumpSortExhausted: a content failure drives sort-attempt exhaustion (sortAttempt reaches 3, no infra counters/events)', (t) => {
  const classifiersPath = require.resolve('./blocked-task-classifiers.js');
  const checkPath = require.resolve('./reject-retry-check.js');

  const realClassifierExports = require(classifiersPath);
  const brainDumpPath = path.join(os.tmpdir(), 'brain-dump.json');

  // A fresh brain dump with one captured entry -- sortAttempt 0, id 'e2'.
  fs.writeFileSync(brainDumpPath, JSON.stringify({ entries: [{ id: 'e2', sortAttempt: 0 }] }));

  // Stub isInfraError -> false. reject-retry-check.js DESTRUCTURES isInfraError at load
  // time (const { isInfraError } = require(...)), so the stub only reaches it after we
  // force that module to re-require: inject the stub, drop the cached module, pull a
  // fresh instance whose gate now consults the stub.
  const stubbed = { ...realClassifierExports, isInfraError: () => false };
  require.cache[classifiersPath].exports = stubbed;
  delete require.cache[checkPath];
  const { stampBrainDumpSortExhausted } = require(checkPath);

  t.after(() => {
    // Restore the real classifier and a real reject-retry-check instance in the cache so
    // no later test sees the stub, and drop the temp brain-dump.json so it does not leak.
    require.cache[classifiersPath].exports = realClassifierExports;
    delete require.cache[checkPath];
    require(checkPath);
    if (fs.existsSync(brainDumpPath)) fs.rmSync(brainDumpPath, { force: true });
  });

  const task = {
    source: 'brain_dump_sort',
    promptContext: { brainDumpEntryId: 'e2' },
    blockedReason: 'content draft rejected by critique',
  };
  // Three content failures: sortAttempt 0 -> 1 -> 2 -> 3.
  stampBrainDumpSortExhausted(task, brainDumpPath);
  stampBrainDumpSortExhausted(task, brainDumpPath);
  stampBrainDumpSortExhausted(task, brainDumpPath);

  const data = JSON.parse(fs.readFileSync(brainDumpPath, 'utf8'));
  const entry = data.entries.find((e) => e && e.id === 'e2');
  assert.ok(entry, 'the brain-dump entry e2 is still present');
  assert.equal(entry.sortAttempt, 3, 'three content failures each consume one sort-attempt');
  assert.ok(entry.sortAttempt >= 3, 'the entry is now ineligible on the content sort-attempt budget');
  assert.ok(entry.infraSortAttemptCount === 0 || entry.infraSortAttemptCount === undefined, 'no infra counter is touched on the content path');
  assert.ok(entry.infraSortExhausted !== true, 'the entry is not marked infra-exhausted');
  assert.ok(Array.isArray(data.sortBudgetEvents) && data.sortBudgetEvents.length >= 1, 'a sortBudgetEvents record is written');
  const evs = data.sortBudgetEvents.filter((e) => e.entryId === 'e2');
  assert.ok(evs.length >= 1, 'the sortBudgetEvents records name entry id e2');
  assert.ok(evs.every((e) => e.action !== 'infra-skip' && e.action !== 'infra-cap-hit'), 'no infra-skip or infra-cap-hit event is recorded for a content failure');
});

// premature-stop (2026-12-07 carry): agentic-draft-common.js detectPrematureStop sets prematureStopNote; the requeue shows that note to the next pass.
test('selectFeedbackBranch/buildFeedbackString: a retryable block with prematureStopNote -> premature-stop feedback carrying the note', () => {
  const { selectFeedbackBranch, buildFeedbackString } = require('./reject-retry-check.js');
  const note = 'The previous pass stopped after 5 of 35 turns without editing and then said it had no tools.';
  const task = { prematureStopNote: note, infraErrorNote: 'should not be picked' };
  assert.equal(selectFeedbackBranch({ task, retryableDraftBlock: true }), 'premature-stop');
  assert.equal(buildFeedbackString({ task, retryableDraftBlock: true }), note);
  assert.equal(selectFeedbackBranch({ task: { infraErrorNote: 'x' }, retryableDraftBlock: true }), 'infra-error', 'without the note the infra-error branch is unchanged');
  assert.equal(selectFeedbackBranch({ task: { prematureStopNote: note }, retryableDraftBlock: false }), 'default', 'only for retryable draft blocks');
});

// Step 1 of 3 (fulfillment exhaustion escalates exactly once).
test('a legacy exhausted-stamped fulfillment task at the attempt limit escalates, not skipped', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = { id: 'obs-legacy', source: 'fixture_observability_fix', blockedStage: 'review',
    blockedReason: "The draft's find string does not match the actual source code.",
    localRejectCount: 2, history: [{ stage: 'exhausted', at: 'x' }] };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-legacy.json'), JSON.stringify(task));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.exhausted, 1);
  assert.ok(fs.existsSync(path.join(d.needsClarificationDir, 'obs-legacy.json')), 'escalated, not skipped');
  clearRegistry();
});

test('a fulfillment task escalates once, and a second pass leaves it in needs-clarification with no further move', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = { id: 'obs-once', source: 'fixture_observability_fix', blockedStage: 'review',
    blockedReason: 'The draft is a refusal, no diff.', localRejectCount: 2, history: [] };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-once.json'), JSON.stringify(task));
  rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  const p = path.join(d.needsClarificationDir, 'obs-once.json');
  assert.ok(fs.existsSync(p));
  const second = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(second.exhausted, 0, 'not re-processed from needs-clarification');
  assert.ok(fs.existsSync(p));
  assert.ok(!fs.existsSync(path.join(d.blockedDir, 'obs-once.json')));
  clearRegistry();
});

test('a fulfillment task with retry budget remaining stays in retry, not escalated', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = { id: 'obs-budget', source: 'fixture_observability_fix', blockedStage: 'review',
    blockedReason: 'r', localRejectCount: 1, history: [] };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-budget.json'), JSON.stringify(task));
  const summary = rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  assert.equal(summary.exhausted, 0);
  assert.ok(!fs.existsSync(path.join(d.needsClarificationDir, 'obs-budget.json')));
  clearRegistry();
});

test('the fulfillment escalation decision does not depend on promptContext.fetchedFiles', () => {
  for (const fetched of [undefined, [{ path: 'src/a.js', content: 'x' }]]) {
    clearRegistry();
    registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
    const d = setupAdhocDirs();
    const task = { id: 'obs-ff', source: 'fixture_observability_fix', blockedStage: 'review',
      blockedReason: 'r', localRejectCount: 2, history: [],
      promptContext: fetched === undefined ? {} : { fetchedFiles: fetched } };
    fs.writeFileSync(path.join(d.blockedDir, 'obs-ff.json'), JSON.stringify(task));
    rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
    assert.ok(fs.existsSync(path.join(d.needsClarificationDir, 'obs-ff.json')), 'escalated with fetchedFiles=' + (fetched ? 'present' : 'absent'));
    clearRegistry();
  }
});

test('a skipped fulfillment escalation (already escalated) appends a history entry naming the task id and reason', () => {
  clearRegistry();
  registerTaskSource('fixture_observability_fix', { priority: 80, next: () => null, candidateFulfillment: true });
  const d = setupAdhocDirs();
  const task = { id: 'obs-skip-hist', source: 'fixture_observability_fix', blockedStage: 'review', blockedReason: 'r',
    localRejectCount: 2, history: [{ stage: 'needs-clarification', at: 'x' }] };
  fs.writeFileSync(path.join(d.blockedDir, 'obs-skip-hist.json'), JSON.stringify(task));
  rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  rejectRetryCheck({ ...d, recordModelOutcome: () => {} });
  const out = JSON.parse(fs.readFileSync(path.join(d.blockedDir, 'obs-skip-hist.json'), 'utf8'));
  const skips = out.history.filter((h) => h.stage === 'skipped');
  assert.equal(skips.length, 1, 'one entry, deduped across ticks');
  assert.match(JSON.stringify(skips[0]), /obs-skip-hist/);
  assert.match(JSON.stringify(skips[0]), /already escalated/);
  clearRegistry();
});

test('a requeued task gets a dispatch row, asked for once and only after its record is back in the queue', () => {
  const { root, blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'row-review', { premiumPriority: true });
  writeBlockedTask(blockedDir, 'row-premise', { blockedStage: undefined, blockedReason: INVALID_PREMISE, source: 'arch_import_review' });
  writeBlockedTask(blockedDir, 'row-draft', { blockedStage: 'draft', blockedReason: 'Local draft call failed: timed out' });
  const calls = [];
  const enqueueTask = (id, project) => { calls.push([id, project, fs.existsSync(path.join(pendingDir, `${id}.json`)), fs.existsSync(path.join(blockedDir, `${id}.json`))]); return { added: true }; };
  const summary = rejectRetryCheck({ blockedDir, pendingDir, pipelineDir: root, enqueueTask, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 3);
  assert.deepEqual(calls.sort(), [['row-draft', root, true, false], ['row-premise', root, true, false], ['row-review', root, true, false]]);
});

test('a task that stays blocked gets no dispatch row, and a row that cannot be added never undoes a requeue', () => {
  const { root, blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'row-stays', { blockedStage: 'apply', blockedReason: 'git conflict' });
  writeBlockedTask(blockedDir, 'row-throws');
  const calls = [];
  const summary = rejectRetryCheck({ blockedDir, pendingDir, pipelineDir: root, enqueueTask: (id) => { calls.push(id); throw new Error('disk full'); }, recordModelOutcome: () => {} });
  assert.deepEqual(calls, ['row-throws']);
  assert.deepEqual([summary.requeued, summary.errors], [1, 0]);
  assert.ok(fs.existsSync(path.join(pendingDir, 'row-throws.json')));
  assert.ok(fs.existsSync(path.join(blockedDir, 'row-stays.json')));
});
