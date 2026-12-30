'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for apply-retry-check.js's applyRetryCheck() -- mirrors
// reject-retry-check.test.js's own coverage shape for the apply-stage sibling
// (2026-08-24, pipeline hardening: apply-failed tasks used to sit in queue/blocked/
// forever requiring a human to manually diagnose and requeue -- see that module's own
// header for the real live incident this closes).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { applyRetryCheck, isDivergedHistoryFailure } = require('./apply-retry-check.js');

// Every scratch dir this file makes is removed when the file's tests end (FF-5/5a of the /dev/shm scratch cleaner feature): the
// mkdtemp calls below go through tmpDir(), and the after() hook from node:test deletes them all, pass or fail.
const madeDirs = new Set();
function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  madeDirs.add(dir);
  return dir;
}
test.after(() => {
  for (const dir of madeDirs) fs.rmSync(dir, { recursive: true, force: true });
  madeDirs.clear();
});

function setupDirs() {
  const root = tmpDir('apply-retry-test-');
  const blockedDir = path.join(root, 'queue', 'blocked');
  const pendingDir = path.join(root, 'queue', 'pending');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.mkdirSync(pendingDir, { recursive: true });
  return { root, blockedDir, pendingDir };
}

function writeBlockedTask(blockedDir, id, extra = {}) {
  const task = { id, blockedStage: 'apply', blockedReason: 'git apply failed: patch does not apply', history: [], ...extra };
  fs.writeFileSync(path.join(blockedDir, `${id}.json`), JSON.stringify(task, null, 2));
  return task;
}

test('applyRetryCheck requeues an apply-failed task under the retry cap', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { applyRetryCount: 0 });

  const summary = applyRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.requeued, 1);
  assert.equal(summary.exhausted, 0);
  assert.ok(fs.existsSync(path.join(pendingDir, 'task-1.json')));
  assert.ok(!fs.existsSync(path.join(blockedDir, 'task-1.json')));
  const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, 'task-1.json'), 'utf8'));
  assert.equal(requeued.applyRetryCount, 1);
});

test('applyRetryCheck ignores a review-stage rejection -- only blockedStage==="apply" is its job', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { blockedStage: 'review', localRejectCount: 0 });

  const summary = applyRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.checked, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'a review rejection must be left for reject-retry-check.js, not touched here');
});

test('applyRetryCheck stamps exhausted exactly once when the retry cap is hit, not on every call', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { applyRetryCount: 2 });

  const first = applyRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
  assert.equal(first.exhausted, 1);
  const afterFirst = JSON.parse(fs.readFileSync(path.join(blockedDir, 'task-1.json'), 'utf8'));
  assert.equal(afterFirst.history.filter((h) => h.stage === 'exhausted').length, 1);

  for (let i = 0; i < 5; i++) {
    applyRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
  }
  const afterMany = JSON.parse(fs.readFileSync(path.join(blockedDir, 'task-1.json'), 'utf8'));
  assert.equal(afterMany.history.filter((h) => h.stage === 'exhausted').length, 1, 'must not re-append exhausted on every tick');
});

test('applyRetryCheck leaves a non-JSON/unreadable file alone and counts it as an error, not a crash', () => {
  const { blockedDir, pendingDir } = setupDirs();
  fs.writeFileSync(path.join(blockedDir, 'broken.json'), '{not valid json');

  const summary = applyRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.errors, 1);
  assert.ok(fs.existsSync(path.join(blockedDir, 'broken.json')));
  // A JSON.parse failure is a 'parse' error, not a 'write' one -- see the fix's own
  // header comment on `step` for why this distinction was wrong before.
  assert.equal(summary.errorDetails[0].step, 'parse');
});

test('applyRetryCheck reports step "record" (not "write") when recordModelOutcome itself throws', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { applyRetryCount: 0 });

  const summary = applyRetryCheck({
    blockedDir, pendingDir,
    recordModelOutcome: () => { throw new Error('model-stats db is locked'); },
  });

  assert.equal(summary.errors, 1);
  assert.equal(summary.errorDetails[0].step, 'record');
  assert.match(summary.errorDetails[0].message, /model-stats db is locked/);
  // Nothing should have moved -- the requeue write never happened.
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')));
  assert.ok(!fs.existsSync(path.join(pendingDir, 'task-1.json')));
});

test('applyRetryCheck returns an all-zero summary when queue/blocked/ does not exist at all', () => {
  const root = tmpDir('apply-retry-test-');
  const summary = applyRetryCheck({
    blockedDir: path.join(root, 'queue', 'blocked'),
    pendingDir: path.join(root, 'queue', 'pending'),
    recordModelOutcome: () => {},
  });
  assert.deepEqual(summary, { checked: 0, requeued: 0, exhausted: 0, resolved: 0, released: 0, held: 0, errors: 0, errorDetails: [] });
});

// 2026-09-17 (decompose_design_question AC-60/AC-61): git-runner.js's resetToMain()/
// prepareStackedBranch() throw this exact shape when the working checkout and
// origin/<main> have each moved ahead independently -- a git-state problem, never
// fixable by redrafting the diff. See isDivergedHistoryFailure's own header.

const DIVERGED_REASON = "resetToMain: local master and origin/master have diverged (each has commit(s) the other lacks) -- needs a human to reconcile, not an automatic reset";

test('isDivergedHistoryFailure recognizes the exact resetToMain/prepareStackedBranch diverged-history wording', () => {
  assert.equal(isDivergedHistoryFailure({ blockedStage: 'apply', blockedReason: DIVERGED_REASON }), true);
  assert.equal(isDivergedHistoryFailure({ blockedStage: 'apply', blockedReason: 'git apply failed: patch does not apply' }), false);
  assert.equal(isDivergedHistoryFailure({ blockedStage: 'review', blockedReason: DIVERGED_REASON }), false, 'must still be a real apply failure, not just matching text on any stage');
});

test('applyRetryCheck keeps a diverged-history apply failure in blocked/ with diverged-state metadata, never blind-retrying it', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { blockedReason: DIVERGED_REASON, applyRetryCount: 0 });
  const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });

  const summary = applyRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  assert.equal(summary.held, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'must stay in blocked/ with metadata');
  assert.ok(!fs.existsSync(path.join(needsClarificationDir, 'task-1.json')), 'must not go to needs-clarification');
  const kept = JSON.parse(fs.readFileSync(path.join(blockedDir, 'task-1.json'), 'utf8'));
  assert.equal(kept.applyRetryCount, 0, 'never spent a retry -- this was never eligible for a blind redraft in the first place');
  assert.ok(kept.divergedMainError, 'must carry the diverged-state metadata');
  assert.equal(kept.divergedMainError.reason, DIVERGED_REASON, 'reason must be the original blockedReason');
  assert.ok(Array.isArray(kept.divergedMainError.localOnly), 'localOnly must be an array');
  assert.ok(Array.isArray(kept.divergedMainError.remoteOnly), 'remoteOnly must be an array');
  assert.ok(kept.history.some((h) => h.stage === 'blocked' && /diverged main detected/.test(h.detail || '')), 'history event must be blocked, not needs-clarification');
});

test('applyRetryCheck keeps a diverged-history failure in blocked/ even if already escalated once', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', {
    blockedReason: DIVERGED_REASON,
    applyRetryCount: 0,
    history: [{ stage: 'blocked', detail: 'diverged main detected -- keeping in blocked with diverged-state metadata, not needs-clarification' }],
  });
  const needsClarificationDir = path.join(pendingDir, '..', 'needs-clarification');
  fs.mkdirSync(needsClarificationDir, { recursive: true });

  const summary = applyRetryCheck({ blockedDir, pendingDir, needsClarificationDir, recordModelOutcome: () => {} });

  // Stays in blocked/ (held), never moves to needs-clarification or pending/.
  assert.equal(summary.held, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'must stay in blocked/');
  assert.ok(!fs.existsSync(path.join(needsClarificationDir, 'task-1.json')), 'must not go to needs-clarification');
  assert.ok(!fs.existsSync(path.join(pendingDir, 'task-1.json')), 'must not go to pending/');
});

test('applyRetryCheck keeps a diverged-history failure in blocked/ even without needsClarificationDir (back-compat)', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'task-1', { blockedReason: DIVERGED_REASON, applyRetryCount: 0 });

  const summary = applyRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  // Stays in blocked/ (held) with metadata -- never requeued, never goes to pending/.
  assert.equal(summary.held, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(fs.existsSync(path.join(blockedDir, 'task-1.json')), 'must stay in blocked/');
  const kept = JSON.parse(fs.readFileSync(path.join(blockedDir, 'task-1.json'), 'utf8'));
  assert.ok(kept.divergedMainError, 'must carry the diverged-state metadata');
});

// --- apply-stage "find string not found" on a candidate whose own site is already fixed -----
// 2026-09-18 (observability-fix-ac-169): a scanner-derived candidate whose edit's `find`
// string no longer matches because the flagged code was since fixed by unrelated work. Every
// redraft re-anchors on the same stale candidate; after MAX_APPLY_RETRIES the task was
// stamped 'exhausted' and left in blocked/ forever. When the source's own deterministic
// scanner rules confirm the candidate's site is clean (premise-recheck-decision.js's
// decideFindingResolved), it is landed as the documented FALSE POSITIVE dismissal instead.

const FIND_MISS = 'find string not found in src/local-draft.js';

function setupWithApproved() {
  const d = setupDirs();
  const approvedDir = path.join(d.root, 'queue', 'approved');
  const needsClarificationDir = path.join(d.root, 'queue', 'needs-clarification');
  return { ...d, approvedDir, needsClarificationDir };
}

test('applyRetryCheck lands a find-string-miss whose site is verifiably resolved as a FALSE POSITIVE approval', () => {
  const { blockedDir, pendingDir, approvedDir } = setupWithApproved();
  writeBlockedTask(blockedDir, 'ac-169', {
    source: 'observability_fix', blockedReason: FIND_MISS, applyRetryCount: 0,
    implementResponse: '{"mode":"edit","file":"src/local-draft.js","find":"old","replace":"new"}',
  });

  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, decideResolved: () => true, recordModelOutcome: () => {} });

  assert.equal(summary.resolved, 1);
  assert.equal(summary.requeued, 0);
  assert.ok(!fs.existsSync(path.join(blockedDir, 'ac-169.json')));
  assert.ok(!fs.existsSync(path.join(pendingDir, 'ac-169.json')));
  const t = JSON.parse(fs.readFileSync(path.join(approvedDir, 'ac-169.json'), 'utf8'));
  assert.match(t.implementResponse, /^FALSE POSITIVE\b/, 'the stale edit must be replaced, or apply would just fail on it again');
  assert.equal(t.blockedReason, undefined);
  assert.equal(t.blockedStage, undefined);
  assert.equal(t.reviewProvider, 'deterministic-apply-site-resolved');
  assert.ok(t.history.some((h) => h.stage === 'approved'), 'audit trail: an approved history event');
});

test('applyRetryCheck still resolves a find-string-miss AFTER the retry cap was already reached (the AC-169 state)', () => {
  const { blockedDir, pendingDir, approvedDir } = setupWithApproved();
  writeBlockedTask(blockedDir, 'ac-169', {
    source: 'observability_fix', blockedReason: FIND_MISS, applyRetryCount: 2,
    history: [{ stage: 'exhausted', at: '2026-09-09T00:00:00Z' }],
  });

  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, decideResolved: () => true, recordModelOutcome: () => {} });

  assert.equal(summary.resolved, 1);
  assert.ok(fs.existsSync(path.join(approvedDir, 'ac-169.json')));
});

test('applyRetryCheck falls back to the ordinary retry when the site is NOT verifiably resolved', () => {
  const { blockedDir, pendingDir, approvedDir } = setupWithApproved();
  writeBlockedTask(blockedDir, 'ac-169', { source: 'observability_fix', blockedReason: FIND_MISS, applyRetryCount: 0 });

  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, decideResolved: () => false, recordModelOutcome: () => {} });

  assert.equal(summary.resolved, 0);
  assert.equal(summary.requeued, 1);
  assert.ok(fs.existsSync(path.join(pendingDir, 'ac-169.json')));
});

test('applyRetryCheck only consults the resolver for a find-string miss, not any other apply failure', () => {
  const { blockedDir, pendingDir, approvedDir } = setupWithApproved();
  writeBlockedTask(blockedDir, 'conflict', { blockedReason: 'git apply failed: patch does not apply', applyRetryCount: 0 });
  let consulted = 0;

  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, decideResolved: () => { consulted += 1; return true; }, recordModelOutcome: () => {} });

  assert.equal(consulted, 0);
  assert.equal(summary.resolved, 0);
  assert.equal(summary.requeued, 1);
});

test('applyRetryCheck escalates an apply failure that exhausted its retries to needs-clarification instead of parking it forever', () => {
  const { blockedDir, pendingDir, approvedDir, needsClarificationDir } = setupWithApproved();
  writeBlockedTask(blockedDir, 'stuck', { source: 'observability_fix', blockedReason: FIND_MISS, applyRetryCount: 2 });

  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, needsClarificationDir, decideResolved: () => false, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(!fs.existsSync(path.join(blockedDir, 'stuck.json')), 'no longer parked in blocked/');
  const t = JSON.parse(fs.readFileSync(path.join(needsClarificationDir, 'stuck.json'), 'utf8'));
  assert.equal(t.needsClarification.reason, 'apply-failed');
  assert.match(String(t.needsClarification.openQuestions), /find string not found/);
  assert.ok(t.history.some((h) => h.stage === 'exhausted'));
  assert.ok(t.history.some((h) => h.stage === 'needs-clarification'));
});

test('applyRetryCheck without needsClarificationDir keeps the original stamp-once-and-stay behaviour on exhaustion', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'stuck', { applyRetryCount: 2 });

  const summary = applyRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });

  assert.equal(summary.exhausted, 1);
  assert.ok(fs.existsSync(path.join(blockedDir, 'stuck.json')));
});

// 2026-09-23 (change_review backlog incident): a dirty apply clone is INFRASTRUCTURE, not a draft failure.
const DIRTY_REASON = 'applyDirectToMainBatch crashed before producing a result: Command failed: git checkout -B agent/triage-queue origin/agent/triage-queue\nerror: Your local changes to the following files would be overwritten by checkout:\n\tDocs/OBSERVABILITY_FIX_CANDIDATES.md';

test('applyRetryCheck: an infra (dirty apply clone) failure is HELD -- not requeued, no retry burned -- while the clone is still dirty', () => {
  const { root, blockedDir, pendingDir } = setupDirs();
  const approvedDir = path.join(root, 'queue', 'approved');
  writeBlockedTask(blockedDir, 'infra-1', { blockedReason: DIRTY_REASON, applyRetryCount: 1 });

  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {}, isApplyCloneClean: () => false });

  assert.equal(summary.held, 1);
  assert.equal(summary.requeued, 0);
  assert.equal(fs.existsSync(path.join(pendingDir, 'infra-1.json')), false, 'no redraft');
  const held = JSON.parse(fs.readFileSync(path.join(blockedDir, 'infra-1.json'), 'utf8'));
  assert.equal(held.applyRetryCount, 1, 'retry count untouched');
  assert.equal(held.history.filter((h) => h.stage === 'infra-held').length, 1);

  applyRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {}, isApplyCloneClean: () => false });
  const again = JSON.parse(fs.readFileSync(path.join(blockedDir, 'infra-1.json'), 'utf8'));
  assert.equal(again.history.filter((h) => h.stage === 'infra-held').length, 1, 'stamped once, never re-fired per tick');
});

test('applyRetryCheck: once the apply clone is clean, an infra failure is released to approved/ to RE-APPLY (no redraft), even at the retry cap', () => {
  const { root, blockedDir, pendingDir } = setupDirs();
  const approvedDir = path.join(root, 'queue', 'approved');
  writeBlockedTask(blockedDir, 'infra-2', { blockedReason: DIRTY_REASON, applyRetryCount: 2, implementResponse: '### AC-1 · x' });

  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {}, isApplyCloneClean: () => true });

  assert.equal(summary.released, 1);
  assert.equal(summary.exhausted, 0, 'the cap is for draft failures, not infra');
  assert.equal(fs.existsSync(path.join(pendingDir, 'infra-2.json')), false);
  const released = JSON.parse(fs.readFileSync(path.join(approvedDir, 'infra-2.json'), 'utf8'));
  assert.equal(released.implementResponse, '### AC-1 · x', 'the approved result is kept as-is');
  assert.equal(released.blockedStage, undefined);
  assert.equal(released.blockedReason, undefined);
  assert.equal(released.status, 'approved');
});

test('applyRetryCheck: the rebase-on-dirty-tree and assertCleanTree messages are also classed as infra; a real patch conflict is not', () => {
  const { isInfraApplyFailure } = require('./apply-retry-check.js');
  const mk = (blockedReason) => ({ blockedStage: 'apply', blockedReason });
  assert.equal(isInfraApplyFailure(mk('git rebase origin/master\nerror: cannot rebase: You have unstaged changes.')), true);
  assert.equal(isInfraApplyFailure(mk('apply clone is dirty (uncommitted tracked changes: a.md) -- refusing')), true);
  assert.equal(isInfraApplyFailure(mk('git apply failed: patch does not apply')), false);
  assert.equal(isInfraApplyFailure({ blockedStage: 'review', blockedReason: DIRTY_REASON }), false);
});

// 2026-09-28: real incident text (function-length-agent-manager-src-git-runner-js-53) --
// a candidatesPath bug resolved the doc path against the live checkout instead of the
// apply clone, so `git add <that absolute path>` failed with git's own "is outside
// repository at" error before any content was staged. This is infrastructure exactly
// like the three shapes above, not a draft-quality problem -- 20+ function_length_review
// tasks burned a real applyRetryCount slot on this before the underlying path bug itself
// was fixed (hygiene PR #50, 2026-09-26); this regex is what stops it from happening
// again for any future path-config mismatch of the same shape.
const OUTSIDE_REPO_REASON = "writeArtifact failed: Command failed: git add /media/wok/model-cache/agent-manager/Docs/FUNCTION_LENGTH_CANDIDATES.md\nfatal: /media/wok/model-cache/agent-manager/Docs/FUNCTION_LENGTH_CANDIDATES.md: '/media/wok/model-cache/agent-manager/Docs/FUNCTION_LENGTH_CANDIDATES.md' is outside repository at '/media/model-cache/github/agent-manager-apply'\n";
test('applyRetryCheck: a candidate-doc path resolved outside the apply clone ("is outside repository at") is classed as infra, not a draft failure', () => {
  const { isInfraApplyFailure } = require('./apply-retry-check.js');
  assert.equal(isInfraApplyFailure({ blockedStage: 'apply', blockedReason: OUTSIDE_REPO_REASON }), true);
  assert.equal(isInfraApplyFailure({ blockedStage: 'review', blockedReason: OUTSIDE_REPO_REASON }), false);
});

// 2026-09-26: a git subprocess timeout at apply is infrastructure (arch-discovery-community-12: approved 2/3, then 3 x
// "spawnSync git ETIMEDOUT" burned both apply retries and escalated as a 'design-decision').
const TIMEOUT_REASON = 'applyDirectToMainBatch crashed before producing a result: spawnSync git ETIMEDOUT\n    at Object.spawnSync (node:internal/child_process:1120:20)';
const TIMEOUT_REASON_ANNOTATED = 'applyDirectToMainBatch crashed before producing a result: git push -u origin agent/triage-queue timed out after 60000ms (ETIMEDOUT): spawnSync git ETIMEDOUT';

test('applyRetryCheck: a git ETIMEDOUT apply failure is released to approved/ to re-apply (no redraft, no retry burned), and counted', () => {
  const { root, blockedDir, pendingDir } = setupDirs();
  const approvedDir = path.join(root, 'queue', 'approved');
  writeBlockedTask(blockedDir, 'to-1', { blockedReason: TIMEOUT_REASON, applyRetryCount: 2, implementResponse: '### AC-1 · x' });
  writeBlockedTask(blockedDir, 'to-2', { blockedReason: TIMEOUT_REASON_ANNOTATED, applyRetryCount: 0, implementResponse: '### AC-2 · y' });

  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {}, isApplyCloneClean: () => true });

  assert.equal(summary.released, 2);
  assert.equal(summary.exhausted, 0);
  for (const id of ['to-1', 'to-2']) {
    const r = JSON.parse(fs.readFileSync(path.join(approvedDir, `${id}.json`), 'utf8'));
    assert.equal(r.applyTimeoutReleases, 1);
    assert.equal(r.status, 'approved');
    assert.equal(r.blockedReason, undefined);
  }
  assert.equal(fs.existsSync(path.join(pendingDir, 'to-1.json')), false, 'no redraft');
});

test('applyRetryCheck: after APPLY_TIMEOUT_MAX_RELEASES timeouts the failure is no longer infra and takes the normal retry/escalation path', () => {
  const { isInfraApplyFailure } = require('./apply-retry-check.js');
  const mk = (n) => ({ blockedStage: 'apply', blockedReason: TIMEOUT_REASON, applyTimeoutReleases: n });
  assert.equal(isInfraApplyFailure(mk(0)), true);
  assert.equal(isInfraApplyFailure(mk(3)), true);
  assert.equal(isInfraApplyFailure(mk(4)), false);
  assert.equal(isInfraApplyFailure({ blockedStage: 'review', blockedReason: TIMEOUT_REASON }), false);
  assert.equal(isInfraApplyFailure({ blockedStage: 'apply', blockedReason: 'git apply failed: patch does not apply' }), false);
});

// 2026-10-08 (TaxHarvest AC-271): a find-string miss redrafts with the REAL nearby lines, not just the bare reason.
test('applyRetryCheck: a find-string miss is requeued with the failing edit and the real file lines as priorRejectionFeedback (once)', () => {
  const { blockedDir, pendingDir } = setupDirs();
  const repoRoot = tmpDir('apply-retry-repo-');
  fs.writeFileSync(path.join(repoRoot, 'a.py'), 'import os\n\ndef run(x):\n    return x + 1\n');
  writeBlockedTask(blockedDir, 'ac-271', {
    blockedReason: 'find string not found in a.py',
    implementResponse: JSON.stringify([{ mode: 'edit', file: 'a.py', find: 'def run(x, y):', replace: 'def run(x):' }]),
  });
  const summary = applyRetryCheck({ blockedDir, pendingDir, repoRoot, recordModelOutcome: () => {}, decideResolved: () => false });
  assert.equal(summary.requeued, 1);
  const t = JSON.parse(fs.readFileSync(path.join(pendingDir, 'ac-271.json'), 'utf8'));
  assert.equal(t.priorRejectionFeedback.length, 1);
  assert.match(t.priorRejectionFeedback[0], /find string not found in a\.py/);
  assert.match(t.priorRejectionFeedback[0], /3\| def run\(x\):/);
});

test('applyRetryCheck: a non-find apply failure gets no find feedback; an unparsable edit set does not break the requeue', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'other-fail', { implementResponse: JSON.stringify([{ mode: 'edit', file: 'a.py', find: 'zz', replace: 'y' }]) });
  writeBlockedTask(blockedDir, 'junk', { blockedReason: 'find string not found in a.py', implementResponse: 'not json at all' });
  const summary = applyRetryCheck({ blockedDir, pendingDir, repoRoot: os.tmpdir(), recordModelOutcome: () => {}, decideResolved: () => false });
  assert.equal(summary.requeued, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(pendingDir, 'other-fail.json'), 'utf8')).priorRejectionFeedback, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(pendingDir, 'junk.json'), 'utf8')).priorRejectionFeedback, undefined);
});

test('applyRetryCheck: the find feedback is not appended twice for the same failing edit set', () => {
  const { blockedDir, pendingDir } = setupDirs();
  const repoRoot = tmpDir('apply-retry-repo-');
  fs.writeFileSync(path.join(repoRoot, 'a.py'), 'import os\n\ndef run(x):\n    return x + 1\n');
  const implementResponse = JSON.stringify([{ mode: 'edit', file: 'a.py', find: 'def run(x, y):', replace: 'def run(x):' }]);
  writeBlockedTask(blockedDir, 'dup', { blockedReason: 'find string not found in a.py', implementResponse });
  applyRetryCheck({ blockedDir, pendingDir, repoRoot, recordModelOutcome: () => {}, decideResolved: () => false });
  const first = JSON.parse(fs.readFileSync(path.join(pendingDir, 'dup.json'), 'utf8'));
  fs.unlinkSync(path.join(pendingDir, 'dup.json'));
  fs.writeFileSync(path.join(blockedDir, 'dup.json'), JSON.stringify({ ...first, blockedStage: 'apply', blockedReason: 'find string not found in a.py' }));
  applyRetryCheck({ blockedDir, pendingDir, repoRoot, recordModelOutcome: () => {}, decideResolved: () => false });
  const second = JSON.parse(fs.readFileSync(path.join(pendingDir, 'dup.json'), 'utf8'));
  assert.equal(second.priorRejectionFeedback.length, 1);
});

// Approved-record apply handling (network release, redraft field clearing).
const APPROVED_VOTES = [{ vote: 'approve' }, { vote: 'approve' }];

test('approved record blocked on a network error returns to approved/ with its draft intact', () => {
  const { root, blockedDir, pendingDir } = setupDirs();
  const approvedDir = path.join(root, 'queue', 'approved');
  writeBlockedTask(blockedDir, 'net-1', {
    blockedReason: 'git fetch failed: connection reset by peer',
    localVerdict: 'approved', localVotes: APPROVED_VOTES, rawDiff: 'DIFF-A', applyRetryCount: 0,
  });
  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 0);
  assert.equal(summary.released, 1);
  assert.equal(fs.existsSync(path.join(pendingDir, 'net-1.json')), false, 'must not be redrafted');
  const out = JSON.parse(fs.readFileSync(path.join(approvedDir, 'net-1.json'), 'utf8'));
  assert.equal(out.rawDiff, 'DIFF-A');
  assert.deepEqual(out.localVotes, APPROVED_VOTES);
  assert.equal(out.applyRetryCount, 0, 'redraft budget untouched');
  assert.equal(out.localVerdict, 'approved');
  assert.equal(out.blockedStage, 'apply');
  assert.ok(out.history.some((h) => /^apply retried after /.test(h.detail || '')));
});

test('approved record blocked on a content failure is requeued and its draft fields are cleared', () => {
  const { blockedDir, pendingDir } = setupDirs();
  writeBlockedTask(blockedDir, 'conf-1', {
    blockedReason: 'git apply failed: patch does not apply',
    localVerdict: 'approved', localVotes: APPROVED_VOTES, rawDiff: 'DIFF-B',
    acceptanceResults: [{ ok: true }], applyRetryCount: 0,
  });
  const summary = applyRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
  assert.equal(summary.requeued, 1);
  const out = JSON.parse(fs.readFileSync(path.join(pendingDir, 'conf-1.json'), 'utf8'));
  assert.equal(out.rawDiff, undefined);
  assert.equal(out.localVotes, undefined);
  assert.equal(out.acceptanceResults, undefined);
  assert.equal(out.planResponse, undefined);
  assert.equal(out.implementResponse, undefined);
});

test('approved record at applyNetworkReleases cap with a network error is held, not released again', () => {
  const { root, blockedDir, pendingDir } = setupDirs();
  const approvedDir = path.join(root, 'queue', 'approved');
  writeBlockedTask(blockedDir, 'net-cap', {
    blockedReason: 'git fetch failed: Could not resolve host: github.com',
    localVerdict: 'approved', localVotes: APPROVED_VOTES, rawDiff: 'DIFF-C',
    applyRetryCount: 0, applyNetworkReleases: 4,
  });
  const summary = applyRetryCheck({ blockedDir, pendingDir, approvedDir, recordModelOutcome: () => {} });
  assert.equal(summary.released, 0);
  assert.equal(summary.held, 1);
  assert.ok(fs.existsSync(path.join(blockedDir, 'net-cap.json')));
});
