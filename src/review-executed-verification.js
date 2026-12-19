'use strict';

// Executed verification, the first deterministic stage runReview runs after the fact-check gates (roadmap step 1, piece P6.1). Moved out of review-task.js
// with the helpers only it needs; review-task.js imports and re-exports them, so every other importer is unchanged. The stage returns a blocked review
// result, or null to let runReview carry on to the next stage.

const { resolveSourceName } = require('./task-source-registry.js');
const { resolveGroundingRef } = require('./stacked-grounding.js');
const { appendHistoryEvent } = require('./task-history.js');
const { classifyCoveringFailures, formatTestName } = require('./review-differential-tests.js');
const { renderFailureText, summarizeRunnerFailures } = require('./lib/verification-failure-text.js');
const { failureSignature, routeVerdict } = require('./lib/verification-failure-signature.js');
const { precheckPatch } = require('./lib/verification-patch-precheck.js');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { boxed, isolationError, BOXED_SPAWN } = require('./test-box.js');

// --- executed verification (2026-09-30) ---------------------------------------------------------
// The reviewer votes on the draft's own NARRATED "Acceptance:" results and never reproduces any of them. review-verify.js applies the diff in a
// private scratch worktree, runs the tests that cover it and re-runs the commands the draft claims PASS on (sandboxed), and returns failed /
// passed / inconclusive. Only a genuine `failed` blocks; `inconclusive` (diff will not apply -- often a stacked slice that depends on an unmerged
// one --, sandbox missing, timeout, nothing runnable) goes on to the vote exactly as before. Kill switch: AGENT_MANAGER_REVIEW_EXECUTED_VERIFY=false.
// 2026-10-07: must exceed review-verify.js's test timeout (210s) plus the syntax/command checks, or the
// budget clamp turns a slow-but-passing covering suite into a timeout. Override with
// AGENT_MANAGER_REVIEW_VERIFY_BUDGET_MS.
const EXECUTED_VERIFY_BUDGET_MS = 360000;

const EV_MAX_ITEMS = 6;

// Changed-file syntax gate result (review-verify checkChangedFilesSyntax): counts, plus the skipped files with the reason, capped.
function summariseSyntax(s) {
  const list = (a) => (Array.isArray(a) ? a : []).slice(0, EV_MAX_ITEMS).map((x) => String(x).slice(0, 160));
  return {
    checked: Array.isArray(s.checked) ? s.checked.length : 0,
    failed: list(s.failed),
    preexisting: list(s.preexisting),
    skipped: (Array.isArray(s.skipped) ? s.skipped : []).slice(0, EV_MAX_ITEMS)
      .map((x) => ({ file: String((x && x.file) || '').slice(0, 160), reason: String((x && x.reason) || '').slice(0, 120) })),
  };
}

// HUB0184 · 2/4: unified diff extractor -- the executed-verification gate used to be hard-gated to
// adhoc implement drafts, but ANY source whose draft carries a real diff (agentic-draft-common.js
// captures the worktree diff into task.rawDiff, source-agnostic) deserves the same covering-test
// check. Returns the task's diff string when the gate should run, or null when it must stay off:
// no diff at all, or an adhoc draft that did not resolve to 'implemented' (those never ran a
// covering suite, so the pre-HUB0184 adhoc-only condition is preserved exactly).
function extractTaskDiff(task) {
  if (!task || typeof task !== 'object') return null;
  if (typeof task.rawDiff !== 'string' || !task.rawDiff.trim()) return null;
  if (resolveSourceName(task) === 'adhoc' && task.adhocResolution !== 'implemented') return null;
  return task.rawDiff;
}

// A compact, record-safe view of a review-verify result for task.executedVerification (no raw output beyond what a redraft needs).
// HUB0184 · 2/4: ran/result/timestamp/failedTests are the flat fields the dashboard reads; the
// existing status/at/tests/commands shape stays put for the voters and the redraft feedback.
function summariseExecutedVerification(ev) {
  const at = new Date().toISOString();
  const failedTests = (ev.tests && Array.isArray(ev.tests.failures) ? ev.tests.failures : []).slice(0, 10).map((f) => renderFailureText(f));
  return {
    ran: true,
    result: ev.status,
    timestamp: at,
    failedTests,
    status: ev.status,
    at,
    reasons: (ev.reasons || []).slice(0, 6).map((r) => String(r).slice(0, 300)),
    tests: ev.tests ? { ran: ev.tests.ran || [], passed: ev.tests.passed, failures: (ev.tests.failures || []).slice(0, 10), ...(ev.tests.preexisting && ev.tests.preexisting.length ? { preexisting: ev.tests.preexisting.slice(0, 10) } : {}), ...(ev.tests.dependentsUnverified && ev.tests.dependentsUnverified.length ? { dependentsUnverified: ev.tests.dependentsUnverified.slice(0, 10) } : {}), ...(ev.tests.passedFiles && ev.tests.passedFiles.length ? { passedFiles: ev.tests.passedFiles.slice(0, 10) } : {}), ...(ev.tests.timedOutFiles && ev.tests.timedOutFiles.length ? { timedOutFiles: ev.tests.timedOutFiles.slice(0, 10) } : {}), ...(ev.tests.preexistingOnlyFiles && ev.tests.preexistingOnlyFiles.length ? { preexistingOnlyFiles: ev.tests.preexistingOnlyFiles.slice(0, 10) } : {}), ...(ev.tests.partial && ev.tests.partial.length ? { partial: ev.tests.partial.slice(0, 6).map((x) => ({ file: x.file, count: x.count, passed: x.passed, tests: (x.tests || []).slice(0, 6).map((t) => String(t).slice(0, 100)) })) } : {}) } : null,
    commands: (ev.commands || []).map((c) => ({
      criterion: String(c.criterion || '').slice(0, 160), command: c.command, claimedPass: !!c.claimedPass, outcome: c.outcome, exitCode: c.exitCode,
    })),
    ...(ev.unpinned && typeof ev.unpinned === 'object' ? { unpinned: summariseUnpinned(ev.unpinned) } : {}),
    ...(ev.syntax && typeof ev.syntax === 'object' ? { syntax: summariseSyntax(ev.syntax) } : {}),
    ...(ev.blockedTests && Array.isArray(ev.blockedTests) && ev.blockedTests.length ? { blockedTests: ev.blockedTests.slice(0, 10).map((t) => String(t).slice(0, 200)) } : {}),
    ...(ev.advisoryTests && Array.isArray(ev.advisoryTests) && ev.advisoryTests.length ? { advisoryTests: ev.advisoryTests.slice(0, 10).map((t) => String(t).slice(0, 200)) } : {}),
  };
}

// Unpinned-change result (review-verify checkUnpinned, brain dump #1664): hunks the covering tests do not pin. Counts are clamped to numbers and the hunk list is capped.
function summariseUnpinned(u) {
  const n = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  return {
    total: n(u.total), checked: n(u.checked), skipped: n(u.skipped),
    hunks: (Array.isArray(u.hunks) ? u.hunks : []).slice(0, EV_MAX_ITEMS)
      .map((h) => ({ file: String((h && h.file) || '').slice(0, 160), start: n(h && h.start), end: n(h && h.end) })),
  };
}

// The block reason doubles as the redraft feedback (reject-retry-check hands blockedReason back to the drafter), so it names what failed.
function executedVerificationBlockReason(ev, options = {}) {
  const mode = options.mode || 'block';
  const isTestOnlyDiff = !!options.isTestOnlyDiff;
  // Refactor escape: a test-only diff should never be blocked by test pinning.
  if (isTestOnlyDiff) return null;
  // Advisory mode: downgrade test-pinning failures to evidence for the voters.
  if (mode === 'advisory') return null;
  const bits = [];
  if (ev.tests && ev.tests.passed === false) {
    const failures = (ev.tests.failures || []).slice(0, 5);
    const names = summarizeRunnerFailures(failures);
    // List only the tests that FAILED, not all tests that were run. The full ran list is
    // preserved in ev.tests.ran for logging/auditing but is not part of the failure message
    // because unrelated tests that happen to be in the suite (pre-existing failures or
    // failures on the base revision) would otherwise be blamed on the diff.
    bits.push(`the tests covering it FAIL${names ? `: ${names}` : ''}`);
  }
  for (const c of (ev.commands || []).filter((x) => x.outcome === 'contradicted')) {
    bits.push(`the draft claimed PASS for \`${c.command}\` but it exits ${c.exitCode}`);
  }
  // Test pinning failures: the covering tests pass with the diff but also pass on the base,
  // meaning the diff is unnecessary (or a refactor that does not change behavior).
  if (ev.blockedTests && Array.isArray(ev.blockedTests) && ev.blockedTests.length) {
    bits.push(`test pinning failed: the covering tests pass on the base without the diff (${ev.blockedTests.length} test(s) unverified)`);
  }
  const tail = (ev.tests && ev.tests.passed === false && ev.tests.raw)
    || ((ev.commands || []).find((c) => c.outcome === 'contradicted') || {}).detail
    || (ev.blockedTests && ev.blockedTests[0] ? String(ev.blockedTests[0]).slice(-700) : '');
  return `Deterministic gate: executed verification failed -- the diff was applied in a scratch worktree and ${bits.join('; ') || (ev.reasons || []).join('; ')}.${tail ? ` Output tail: ${tail}` : ''} No local-model review call spent on a draft whose own tests or claimed checks demonstrably fail.`;
}

// A slice of a hub (stacked branch, dependency, parent hub) can legitimately add something a later sibling wires up.
function isHubChildTask(task) {
  if (!task || typeof task !== 'object') return false;
  return !!(task.stacked || task.parentHub
    || (Array.isArray(task.dependsOn) && task.dependsOn.length) || (Array.isArray(task.softDependsOn) && task.softDependsOn.length)
    || /^HUB\d+\b/.test(String(task.title || '')) || /^HUB\d+-/.test(String(task.id || '')));
}

// --- gate replay, as the voters see it (brain dump "Pipeline yellow hardening 7/8") -----------------------------------------------------------------------
// gate-replay.js replays every gate/guard/detector the diff adds or changes over tasks that already ran. On 2026-10-01 three such drafts passed their own tests and three
// unanimous approve votes while flagging 5.7% of finished tasks, 21% of merged edit drafts, and changing every source's evidence set. The numbers below are what the votes lacked.
const GATE_REPLAY_MAX_ITEMS = 3;

function summariseGateReplay(replay) {
  if (!replay || typeof replay !== 'object') return null;
  const { replayVerdict, gateReplayMaxRate } = require('./gate-replay.js');
  const n = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const cands = Array.isArray(replay.candidates) ? replay.candidates : [];
  const skipped = Array.isArray(replay.skipped) ? replay.skipped : [];
  if (!cands.length && !skipped.length) return null;
  const verdict = replayVerdict(replay, { maxRate: gateReplayMaxRate() });
  return {
    at: new Date().toISOString(), block: verdict.block, blockReasons: verdict.reasons.map((r) => String(r).slice(0, 300)), maxRate: gateReplayMaxRate(),
    candidates: cands.slice(0, GATE_REPLAY_MAX_ITEMS).map((c) => ({
      name: String(c.name || '').slice(0, 80), file: String(c.file || '').slice(0, 120), family: String(c.family || '').slice(0, 20), blocking: !!c.blocking, total: n(c.total), mergedTotal: n(c.mergedTotal),
      beforeFlaggedMerged: c.before ? n(c.before.flaggedMerged) : null, afterFlaggedMerged: c.after ? n(c.after.flaggedMerged) : 0, afterFlagged: c.after ? n(c.after.flagged) : 0,
      rateMerged: Number.isFinite(c.rateMerged) ? c.rateMerged : null, newCount: n(c.newlyFlaggedMergedCount),
      newRateMerged: n(c.mergedTotal) ? n(c.newlyFlaggedMergedCount) / n(c.mergedTotal) : null,
      examples: (Array.isArray(c.newlyFlaggedMerged) ? c.newlyFlaggedMerged : []).slice(0, 3).map((x) => ({ id: String((x && x.id) || '').slice(0, 70), detail: String((x && x.detail) || '').slice(0, 100) })),
    })),
    skipped: skipped.slice(0, GATE_REPLAY_MAX_ITEMS).map((x) => ({ name: String((x && x.name) || '').slice(0, 80), reason: String((x && x.reason) || '').slice(0, 160) })),
  };
}

// True when every file the diff changes is a test file (the refactor escape of the test pinning check). Reads the `diff --git` headers, then the ---/+++ lines.
function diffTouchesOnlyTestFiles(diff) {
  if (!diff || typeof diff !== 'string' || !diff.trim()) return false;
  const filePaths = [];
  const diffRegex = /diff --git a\/(.+?) b\/(.+?)$/gm;
  let match;
  while ((match = diffRegex.exec(diff)) !== null) {
    const oldPath = match[1];
    const newPath = match[2];
    if (oldPath) filePaths.push(oldPath);
    if (newPath && newPath !== oldPath) filePaths.push(newPath);
  }
  if (filePaths.length === 0) {
    const pathRegex = /(?:--- a\/|\+\+\+ b\/)(.+?)$/gm;
    while ((match = pathRegex.exec(diff)) !== null) filePaths.push(match[1]);
  }
  const testPattern = /(^|\/)(test|spec|tests|__tests__)(\/|$)|(\.test\.|\.spec\.)/i;
  return filePaths.length > 0 && filePaths.every((fp) => testPattern.test(fp));
}

// Detect the remote base ref (origin/main if it exists, otherwise origin/master). Uses read-only git branch -r.
function detectBaseRef(repoRoot, stackedBranch) {
  if (!repoRoot || typeof repoRoot !== 'string') return null;
  // A stacked piece's differential base is its hub branch (the base its verify call and precheck use), not main.
  if (stackedBranch) return `origin/${stackedBranch}`;
  let out = '';
  try {
    out = execFileSync('git', ['branch', '-r', '--list', 'origin/*'], { cwd: repoRoot, encoding: 'utf8', timeout: 5000 }).toString();
  } catch (e) {
    return null;
  }
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.includes('origin/main')) return 'origin/main';
  if (lines.includes('origin/master')) return 'origin/master';
  return null;
}

// Populate a scratch directory from a remote ref via git archive | tar. Returns the scratch dir path on success, null on failure.
function populateBaseScratch(repoRoot, baseRef, pipelineDir) {
  if (!repoRoot || !baseRef || !pipelineDir) return null;
  const scratchDir = fs.mkdtempSync(path.join(pipelineDir, 'base-scratch-'));
  try {
    const archive = execFileSync('git', ['archive', baseRef], { cwd: repoRoot, encoding: null, timeout: 30000 });
    const { execSync } = require('node:child_process');
    execSync(`tar -x -f -`, { input: archive, cwd: scratchDir, timeout: 30000 });
  } catch (e) {
    try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch {}
    return null;
  }
  return scratchDir;
}

const BASE_TEST_TIMEOUT_MS = 120000;

// Run the same test files that failed on the branch, but on the base ref code. Returns an array of failure records (strings or {file, name} objects).
function runTestsOnBase(scratchDir, branchFailures, pipelineDir) {
  if (!scratchDir || !Array.isArray(branchFailures) || !branchFailures.length) return [];
  // The base can be a stacked, unmerged branch: these tests run boxed (src/test-box.js). With no box, throw: nothing may be excused as failing on base.
  const unboxable = isolationError(BASE_TEST_TIMEOUT_MS);
  if (unboxable) throw new Error(`the covering tests were not run on the base -- ${unboxable}`);
  const baseFailures = [];
  // For each unique test file mentioned in the branch failures, run it on the base and collect its failures.
  const fileToTests = new Map();
  for (const record of branchFailures) {
    const file = typeof record === 'string' ? '' : (record && typeof record === 'object' ? record.file : '');
    const name = typeof record === 'string' ? record : (record && typeof record === 'object' ? record.name : '');
    if (file) {
      if (!fileToTests.has(file)) fileToTests.set(file, []);
      if (name && !fileToTests.get(file).includes(name)) fileToTests.get(file).push(name);
    }
  }
  // Run each file that has a non-empty file path on the base. Use node --test for JS test files.
  for (const [file, names] of fileToTests) {
    const testFile = path.join(scratchDir, file);
    if (!fs.existsSync(testFile)) continue;
    try {
      const at = boxed('node', ['--test', testFile]);
      const out = execFileSync(at.cmd, at.args, { cwd: scratchDir, encoding: 'utf8', timeout: BASE_TEST_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, ...BOXED_SPAWN });
      // Parse node --test output for failing tests. node:test reports failures with "FAIL" lines.
      const lines = out.split('\n');
      let currentTest = null;
      let currentFile = null;
      for (const line of lines) {
        const failMatch = line.match(/^  FAIL\s+(.+)$/);
        if (failMatch) {
          const testDesc = failMatch[1].trim();
          baseFailures.push({ file, name: testDesc });
          continue;
        }
        const testMatch = line.match(/^\s+-\s+(.+)$/);
        if (testMatch) {
          currentTest = testMatch[1].trim();
        }
      }
    } catch (e) {
      // Test failed or could not run on base -- treat as a failure on base too (pre-existing).
      for (const name of names) {
        baseFailures.push({ file, name });
      }
    }
  }
  // For string-form failures (no file), assume they also fail on base (conservative).
  for (const record of branchFailures) {
    if (typeof record === 'string') {
      baseFailures.push(record);
    }
  }
  return baseFailures;
}

// The stage itself. ctx: { task, repoRoot, pipelineDir, verifyDiffFn, recordModelOutcome, factCheckVerdict }.
function runExecutedVerificationStage({ task, repoRoot, pipelineDir, verifyDiffFn, recordModelOutcome, factCheckVerdict }) {
  // Executed verification: see the block comment above summariseExecutedVerification. HUB0184 · 2/4: any source whose
  // draft carries a real diff (extractTaskDiff), not just adhoc implement drafts -- for an adhoc implemented draft it
  // returns exactly the diff the old adhoc-only gate required, so that path behaves identically to before.
  const extractedDiff = extractTaskDiff(task);
  if (process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY !== 'false' && extractedDiff) {
    // HUB1161 3/5: empty-diff detection before the scratch-worktree test run. The precheck
    // short-circuits the verify call (and any tests / syntax checks it would spawn) when the
    // diff is empty or cannot apply to the repo, returning a hard `failed` with a cause so the
    // downstream voters see a deterministic disposition instead of an inconclusive run. Only
    // runs when repoRoot is a real git worktree; otherwise falls through to the verify flow
    // which creates its own scratch worktree.
    // A stacked hub sub-task is checked (and differenced) against its hub branch, the same base its verify call uses, not the live checkout's main.
    let groundingBranch = null;
    try { groundingBranch = resolveGroundingRef(task, repoRoot); } catch (e) { groundingBranch = null; }
    let pre = null;
    if (repoRoot && fs.existsSync(repoRoot) && fs.existsSync(path.join(repoRoot, '.git'))) {
      try {
        pre = precheckPatch({ diff: extractedDiff, worktree: repoRoot, baseRef: groundingBranch ? `origin/${groundingBranch}` : null });
      } catch (e) {
        // precheck itself errored (e.g. git not installed) -- fall through to verify flow.
        pre = null;
      }
    }
    if (pre && pre.kind === 'patch-empty') {
      // HUB1161 · 4/5: empty-diff is not a retryable failure -- the diff is genuinely empty,
      // so requeueing would just loop. Route to needs-clarification and record the cause so
      // the drafter sees why the task was not requeued.
      task.status = 'needs-clarification';
      task.verdictCause = 'empty-diff';
      task.blockedReason = 'the diff is empty';
      task.blockedStage = 'review';
      appendHistoryEvent(task, 'blocked', 'the diff is empty');
      return { succeeded: true, verdict: 'blocked', blockedReason: task.blockedReason, blockedStage: 'review', factCheckVerdict };
    }
    if (pre && pre.kind === 'patch-apply-failed') {
      // Only block on a real apply failure, not on "no worktree" or "git not installed"
      // (which happen in test environments where repoRoot is not a real git repo).
      const detail = String(pre.detail || '');
      if (!detail.includes('no scratch worktree') && !detail.includes('spawnSync')) {
        // HUB1161 · 4/5: diff-not-applied is not a retryable failure -- the diff cannot be
        // applied, so requeueing would just loop. Route to needs-clarification and record
        // the cause so the drafter sees why the task was not requeued.
        // Name the affected file and the first stderr line. precheck's detail already starts with the
        // "does not apply" prefix, so strip it before taking the snippet to avoid repeating it.
        const filePath = String((pre.conflictDetail && pre.conflictDetail[0] && pre.conflictDetail[0].filePath) || 'unknown file');
        const stderrBody = detail.replace(/^the diff does not apply to the scratch worktree:\s*/, '');
        const stderrLine = stderrBody.split('\n').map((s) => s.trim()).find(Boolean) || 'no stderr captured';
        const reason = `the diff does not apply to the scratch worktree (file: ${filePath}): ${stderrLine}`;
        task.status = 'needs-clarification';
        task.verdictCause = 'diff-not-applied';
        task.blockedReason = reason;
        task.blockedStage = 'review';
        appendHistoryEvent(task, 'blocked', reason);
        return { succeeded: true, verdict: 'blocked', blockedReason: task.blockedReason, blockedStage: 'review', factCheckVerdict };
      }
    }
    let ev = null;
    try {
      const verifyBase = verifyDiffFn || require('./review-verify.js').verifyDiff;
      // 'Not reproduced' check (review-repro.js): only brain-dump-derived adhoc tasks that are not a hub slice.
      const verify = require('./review-repro.js').wantsRepro(task, { hubChild: isHubChildTask(task) }) ? (a) => verifyBase({ ...a, checkRepro: true }) : verifyBase;
      // A stacked hub sub-task builds on its shared branch, not on master -- verify against the same base the draft used.
      const baseBranch = groundingBranch || require('./git-runner.js').detectDefaultBranch(repoRoot);
      const budget = parseInt(process.env.AGENT_MANAGER_REVIEW_VERIFY_BUDGET_MS, 10);
      ev = verify({ taskId: task.id, rawDiff: extractedDiff, acceptanceResults: task.acceptanceResults || [], repoRoot, mainBranch: baseBranch, budgetMs: budget > 0 ? budget : EXECUTED_VERIFY_BUDGET_MS, checkUnpinned: process.env.AGENT_MANAGER_REVIEW_UNPINNED_CHECK !== 'false', pipelineDir, checkReplay: process.env.AGENT_MANAGER_REVIEW_GATE_REPLAY !== 'false' });
    } catch (e) {
      console.error(`[review] executed verification errored for ${task.id} (non-fatal, continuing to the vote): ${e && e.message}`);
    }
    if (ev && ev.status) {
      task.executedVerification = summariseExecutedVerification(ev);
      const reproLib = require('./review-repro.js');
      reproLib.recordRepro(task, ev, appendHistoryEvent);
      const ranTests = ev.tests && ev.tests.ran ? ev.tests.ran.length : 0;
      const confirmed = (ev.commands || []).filter((c) => c.outcome === 'confirmed').length;
      appendHistoryEvent(task, 'advisory', `executed verification: ${ev.status} (${ranTests} covering test file(s), ${confirmed} claimed check(s) re-run and confirmed${ev.unpinned && Array.isArray(ev.unpinned.hunks) && ev.unpinned.hunks.length ? `, ${ev.unpinned.hunks.length} unpinned hunk(s)` : ''}${ev.status === 'inconclusive' && ev.reasons && ev.reasons[0] ? `; ${String(ev.reasons[0]).slice(0, 160)}` : ''})`);
      if (ev.replay) {
        let gr = null;
        try { gr = summariseGateReplay(ev.replay); } catch (e) { console.error(`[review] gate replay summary errored for ${task.id} (non-fatal, continuing): ${e && e.message}`); }
        if (gr) {
          task.gateReplay = gr;
          if (gr.candidates.length) {
            appendHistoryEvent(task, 'advisory', `gate replay: ${gr.candidates.map((c) => `${c.name} flags ${c.afterFlaggedMerged}/${c.mergedTotal} merged tasks (base ${c.beforeFlaggedMerged == null ? 'n/a' : c.beforeFlaggedMerged})`).join('; ')}${gr.block ? ' -- over the limit' : ''}`.slice(0, 480));
          }
          // Advisory by default (the numbers go to the voters); AGENT_MANAGER_GATE_REPLAY_BLOCK=true turns an over-limit result into a deterministic block, like a failing test.
          if (gr.block && process.env.AGENT_MANAGER_GATE_REPLAY_BLOCK === 'true') {
            const reason = `Deterministic gate: replaying the new/changed gate over tasks that already ran -- ${gr.blockReasons.join('; ')}. A gate that flags already-merged work is a false-positive defect; narrow it (exclude what the draft itself creates, fixtures, prose) and add a regression test built from these tasks.`.slice(0, 900);
            task.reviewProvider = 'deterministic-gate-replay';
            recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reason });
            appendHistoryEvent(task, 'blocked', reason);
            const newSignature = failureSignature(reason);
            const previousSignature = task.lastVerdictSignature;
            const routed = routeVerdict(reason, previousSignature);
            if (routed.state === 'needs-fix') {
              task.status = 'needs-fix';
              task.blockedReason = `Repeated executed-verification failure: ${reason}`;
              task.blockedStage = 'review';
              appendHistoryEvent(task, 'advisory', `Executed verification failed again with the same signature (${newSignature.slice(0, 80)}...). Marked needs-fix instead of blocked to avoid retry loop.`);
            }
            task.lastVerdictSignature = routed.signature;
            return { succeeded: true, verdict: routed.state === 'needs-fix' ? 'blocked' : 'blocked', blockedReason: task.blockedReason || reason, blockedStage: 'review', factCheckVerdict };
          }
        }
      }
      const reproBlock = reproLib.blockReason(task.executedVerification.repro);
      if (reproBlock) {
        task.reviewProvider = 'deterministic-repro-check';
        recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reproBlock });
        appendHistoryEvent(task, 'blocked', reproBlock);
        const newSignature = failureSignature(reproBlock);
        const previousSignature = task.lastVerdictSignature;
        const routed = routeVerdict(reproBlock, previousSignature);
        if (routed.state === 'needs-fix') {
          task.status = 'needs-fix';
          task.blockedReason = `Repeated executed-verification failure: ${reproBlock}`;
          task.blockedStage = 'review';
          appendHistoryEvent(task, 'advisory', `Executed verification failed again with the same signature (${newSignature.slice(0, 80)}...). Marked needs-fix instead of blocked to avoid retry loop.`);
        }
        task.lastVerdictSignature = routed.signature;
        return { succeeded: true, verdict: routed.state === 'needs-fix' ? 'blocked' : 'blocked', blockedReason: task.blockedReason || reproBlock, blockedStage: 'review', factCheckVerdict };
      }
      // Test pinning check: if the covering tests pass on the base without the diff, the diff is unnecessary.
      // Mode 'block' blocks; any other mode (default: advisory) downgrades to evidence for the voters.
      // Refactor escape: when the diff only touches test files, downgrade to advisory regardless of mode.
      if (ev.blockedTests && Array.isArray(ev.blockedTests) && ev.blockedTests.length) {
        const pinningMode = process.env.AGENT_MANAGER_REVIEW_TEST_PINNING_MODE || 'advisory';
        const isTestOnlyDiff = diffTouchesOnlyTestFiles(extractTaskDiff(task));
        const reason = executedVerificationBlockReason(ev, { mode: pinningMode, isTestOnlyDiff });
        if (reason) {
          // Block path
          task.reviewProvider = 'deterministic-test-pinning';
          recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reason });
          appendHistoryEvent(task, 'blocked', reason);
          const newSignature = failureSignature(reason);
          const previousSignature = task.lastVerdictSignature;
          const routed = routeVerdict(reason, previousSignature);
          if (routed.state === 'needs-fix') {
            task.status = 'needs-fix';
            task.blockedReason = `Repeated executed-verification failure: ${reason}`;
            task.blockedStage = 'review';
            appendHistoryEvent(task, 'advisory', `Executed verification failed again with the same signature (${newSignature.slice(0, 80)}...). Marked needs-fix instead of blocked to avoid retry loop.`);
          }
          task.lastVerdictSignature = routed.signature;
          return { succeeded: true, verdict: routed.state === 'needs-fix' ? 'blocked' : 'blocked', blockedReason: task.blockedReason || reason, blockedStage: 'review', factCheckVerdict };
        } else {
          // Advisory path (pinningMode !== 'block' OR refactor escape)
          task.testPinningAdvisory = ev.blockedTests;
          const advisoryMsg = isTestOnlyDiff
            ? `test pinning: ${ev.blockedTests.length} test(s) unverified (refactor escape: test-only diff)`
            : `test pinning: ${ev.blockedTests.length} test(s) unverified (advisory)`;
          appendHistoryEvent(task, 'advisory', advisoryMsg);
        }
      }
      // Base-vs-branch differential: when covering tests fail on the branch, also run them on the base ref.
      // If all failures also fail on the base (advisory), pass the gate with an advisory line.
      // Only block when there are failures that pass on the base (blocking).
      if (ev.status === 'failed' && ev.tests && Array.isArray(ev.tests.failures) && ev.tests.failures.length) {
        const branchFailures = ev.tests.failures;
        const baseRef = detectBaseRef(repoRoot, groundingBranch);
        let advisoryNames = [];
        if (baseRef) {
          const scratchDir = populateBaseScratch(repoRoot, baseRef, pipelineDir);
          if (scratchDir) {
            try {
              const baseFailures = runTestsOnBase(scratchDir, branchFailures, pipelineDir);
              const { blocking, advisory } = classifyCoveringFailures({ branchFailures, baseFailures });
              if (blocking.length) {
                // Blocking: some failures pass on the base, so the diff caused them.
                // Fall through to the existing block path below.
                const baseReason = `Deterministic gate: covering tests fail on branch but pass on base (${blocking.length} test(s) diff-caused)`;
                task.reviewProvider = 'deterministic-base-differential';
                recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: baseReason });
                appendHistoryEvent(task, 'blocked', baseReason);
                const newSignature = failureSignature(baseReason);
                const previousSignature = task.lastVerdictSignature;
                const routed = routeVerdict(baseReason, previousSignature);
                if (routed.state === 'needs-fix') {
                  task.status = 'needs-fix';
                  task.blockedReason = `Repeated executed-verification failure: ${baseReason}`;
                  task.blockedStage = 'review';
                  appendHistoryEvent(task, 'advisory', `Executed verification failed again with the same signature (${newSignature.slice(0, 80)}...). Marked needs-fix instead of blocked to avoid retry loop.`);
                }
                task.lastVerdictSignature = routed.signature;
                return { succeeded: true, verdict: routed.state === 'needs-fix' ? 'blocked' : 'blocked', blockedReason: task.blockedReason || baseReason, blockedStage: 'review', factCheckVerdict };
              } else if (advisory.length) {
                // Advisory only: all failures are pre-existing. Pass the gate with an advisory line.
                advisoryNames = advisory.map(formatTestName);
                const advisoryMsg = `Deterministic gate advisory: pre-existing covering test failures (also fail on base): ${advisoryNames.join('; ')}`;
                task.executedVerification.advisoryTests = advisoryNames.slice(0, 10);
                appendHistoryEvent(task, 'advisory', advisoryMsg);
                return { succeeded: true, verdict: 'passed', blockedReason: null, blockedStage: null, factCheckVerdict, advisory: advisoryMsg };
              }
            } catch (e) {
              appendHistoryEvent(task, 'advisory', `Base differential check not done: ${String((e && e.message) || e).slice(0, 300)}`);
              console.error(`[review] base differential check errored for ${task.id} (non-fatal, continuing to vote): ${e && e.message}`);
            }
          }
        }
      }
      if (ev.status === 'failed') {
        const reason = executedVerificationBlockReason(ev);
        task.reviewProvider = 'deterministic-executed-verification';
        recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reason });
        appendHistoryEvent(task, 'blocked', reason);
        const newSignature = failureSignature(reason);
        const previousSignature = task.lastVerdictSignature;
        const routed = routeVerdict(reason, previousSignature);
        if (routed.state === 'needs-fix') {
          task.status = 'needs-fix';
          task.blockedReason = `Repeated executed-verification failure: ${reason}`;
          task.blockedStage = 'review';
          appendHistoryEvent(task, 'advisory', `Executed verification failed again with the same signature (${newSignature.slice(0, 80)}...). Marked needs-fix instead of blocked to avoid retry loop.`);
        }
        task.lastVerdictSignature = routed.signature;
        return { succeeded: true, verdict: routed.state === 'needs-fix' ? 'blocked' : 'blocked', blockedReason: task.blockedReason || reason, blockedStage: 'review', factCheckVerdict };
      }
    }
  }
  return null;
}

module.exports = { runTestsOnBase, EXECUTED_VERIFY_BUDGET_MS, EV_MAX_ITEMS, summariseSyntax, extractTaskDiff, summariseExecutedVerification, summariseUnpinned, executedVerificationBlockReason, isHubChildTask, GATE_REPLAY_MAX_ITEMS, summariseGateReplay, diffTouchesOnlyTestFiles, runExecutedVerificationStage };
