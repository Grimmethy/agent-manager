'use strict';

// The checks of runReview that run just before the vote (roadmap step 1, piece P6.5a): the edit-set syntax gate, the executed-verification stage, the advisory
// checks and the hit-count gate. Each returns a final review result or null to fall through; runPreVoteChecks runs them in the original order.
// Moved out of review-task.js unchanged (the executed-verification and advisory stages already live in their own modules and are only called here).

const { parseJsonMaybeFenced } = require('./json-fence.js');
const { appendHistoryEvent } = require('./task-history.js');
const { runExecutedVerificationStage } = require('./review-executed-verification.js');
const { runAdvisoryChecks } = require('./review-advisory-checks.js');
const { applyUnknownHunkGate } = require('./plan-truncation-gate.js');
const { runPrincipleReview } = require('./review-principles.js');

// ctx: { task, repoRoot, factCheckVerdict, recordModelOutcome, trimmedImplResponse }
function editSetSyntaxGate(ctx) {
  const { task, repoRoot, factCheckVerdict, recordModelOutcome, trimmedImplResponse } = ctx;
  // Edit-set syntax gate (lib/edit-set-syntax.js, 2026-10-08, TaxHarvest AC-271): the executed-verification block below runs only for adhoc drafts that carry
  // a rawDiff, so a Group B draft (a JSON edit set -- arch_review / function_length_fix / observability_fix / change_review_fix ...) was never syntax-checked and
  // an edit that split an import reached pending-merge. Replays the set against the repo and parses every created/edited file; a file that parsed before the
  // edit and does not now is a deterministic block, same discipline as the gates above (no vote is spent). Coverage (checked / skipped with reasons) is
  // stamped on task.editSetSyntax for the voters. Never throws; AGENT_MANAGER_EDIT_SYNTAX_GATE=advisory|off.
  try {
    const { usesGroupB } = require('./lib/apply-core.js');
    const ess = require('./lib/edit-set-syntax.js');
    const essMode = ess.syntaxGateMode();
    if (essMode !== 'off' && usesGroupB(task) && trimmedImplResponse) {
      let editItems = null;
      try { const v = parseJsonMaybeFenced(trimmedImplResponse); editItems = v ? (Array.isArray(v) ? v : [v]) : null; } catch { editItems = null; }
      if (editItems && editItems.some((i) => i && (i.mode === 'edit' || i.mode === 'create'))) {
        const syn = ess.checkEditSetSyntax(editItems, repoRoot);
        task.editSetSyntax = { at: new Date().toISOString(), checked: syn.checked, skipped: syn.skipped, failed: syn.failed.map((f) => f.file), preexisting: syn.preexisting };
        if (syn.failed.length) {
          const reason = `Deterministic gate: edit-set-syntax -- ${ess.syntaxFeedbackFor(syn.failed)}`.slice(0, 900);
          if (essMode === 'advisory') {
            appendHistoryEvent(task, 'advisory', reason.slice(0, 600));
          } else {
            task.reviewProvider = 'deterministic-edit-set-syntax';
            recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reason });
            appendHistoryEvent(task, 'blocked', reason);
            return { succeeded: true, verdict: 'blocked', blockedReason: reason, blockedStage: 'review', factCheckVerdict };
          }
        }
      }
    }
  } catch (e) {
    console.error(`[review] edit-set syntax gate errored for ${task.id} (non-fatal, continuing): ${e && e.message}`);
  }
  return null;
}

// ctx: { task, repoRootForCheck, factCheckVerdict, recordModelOutcome }
function hitCountGate(ctx) {
  const { task, repoRootForCheck, factCheckVerdict, recordModelOutcome } = ctx;
  // Deterministic hit-count gate (2026-09-13, pipeline-debrief Task 2 / Flag 2): when an
  // acceptance criterion asserts a SPECIFIC grep hit count (`grep -n <symbol> <file>` ...
  // "exactly N hits" / "returns N hits"), the count is mechanically determinable via
  // `grep -c <symbol> <file>` -- block the draft with the actual count BEFORE any
  // model-reviewer call, instead of spending a vote re-discovering the same systematic
  // mismatch (the model repeats the symbol in comment + code). No-op when no criterion
  // matches the pattern; never throws (a gate error falls through to the normal vote,
  // same non-fatal discipline as the skip-path / policy-change checks above).
  if (process.env.AGENT_MANAGER_HIT_COUNT_GATE !== 'false'
      && Array.isArray(task.acceptanceCriteria) && task.acceptanceCriteria.length) {
    try {
      const { checkHitCountGate } = require('./hit-count-gate.js');
      const gate = checkHitCountGate({ repoRoot: repoRootForCheck, criteria: task.acceptanceCriteria, rawDiff: task.rawDiff });
      if (gate && gate.verdict === 'blocked') {
        task.reviewProvider = 'deterministic-hit-count';
        recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: gate.blockedReason });
        appendHistoryEvent(task, 'blocked', gate.blockedReason);
        return { succeeded: true, verdict: 'blocked', blockedReason: gate.blockedReason, blockedStage: 'review', factCheckVerdict };
      }
    } catch (e) {
      console.error(`[review] hit-count gate errored for ${task.id} (non-fatal, continuing to the vote): ${e && e.message}`);
    }
  }
  return null;
}

// ctx: { task, factCheckVerdict, recordModelOutcome }
function unnamedDeletionGate(ctx) {
  const { task, factCheckVerdict, recordModelOutcome } = ctx;
  // Unnamed-deletion gate (2026-12-09, agent-manager task ...1796787293658): a diff that DELETES a file the task text (title + raw text) does not name is
  // blocked before any vote, like a failing test. The scope note below the vote (unnamedChangedFiles) was only advice, and the voters approved a patch that
  // deleted four merged files (pipeline-ops src/dedupe-gate.js, src/dedupe-gate.test.js, bin/dedupe-gate.js, bin/dedupe-gate.test.js). A task that wants a
  // file removed names it. AGENT_MANAGER_UNNAMED_DELETION_GATE=advisory (history note only) | off. Never throws.
  const mode = String(process.env.AGENT_MANAGER_UNNAMED_DELETION_GATE || '').trim().toLowerCase();
  if (mode === 'off') return null;
  try {
    const { unnamedDeletedFiles } = require('./lib/draft-side-effects.js');
    const files = unnamedDeletedFiles(task);
    if (!files.length) return null;
    const reason = `Deterministic gate: unnamed-deletion -- the diff deletes ${files.length} file(s) the task text does not name: ${files.slice(0, 8).join(', ')}${files.length > 8 ? ', ...' : ''}. If the deletion is wanted, the task must name each file; otherwise cut the patch from the change's own commits (git diff origin/<base>..HEAD after rebasing).`.slice(0, 900);
    if (mode === 'advisory') {
      appendHistoryEvent(task, 'advisory', reason.slice(0, 600));
      return null;
    }
    task.reviewProvider = 'deterministic-unnamed-deletion';
    recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reason });
    appendHistoryEvent(task, 'blocked', reason);
    return { succeeded: true, verdict: 'blocked', blockedReason: reason, reasons: [reason], blockedStage: 'review', factCheckVerdict };
  } catch (e) {
    console.error(`[review] unnamed-deletion gate errored for ${task && task.id} (non-fatal, continuing): ${e && e.message}`);
    return null;
  }
}

// ctx: { task, repoRoot, factCheckVerdict, recordModelOutcome }
function principleReviewGate(ctx) {
  const { task, repoRoot, factCheckVerdict, recordModelOutcome } = ctx;
  // FF-3: principle review gate. Applies each cited principle's review check to the diff.
  // A failed check is a needs-work verdict naming the P-number and quoting the check.
  // While the principles file is DRAFT, findings are recorded as notes (FF-1) and do
  // not change the verdict. Principles unreadable -> review runs as today and the
  // verdict says 'principles not checked (unreadable)'.
  try {
    const rawDiff = task.rawDiff || '';
    const result = runPrincipleReview({ task, repoRoot, rawDiff });
    if (!result) return null; // Principles disabled
    if (result.problem) {
      appendHistoryEvent(task, 'advisory', `principles not checked: ${result.problem}`.slice(0, 400));
      return null;
    }
    // One short line on every review, P-number first, so the card shows what was checked (or that nothing applied).
    const checkedLine = result.findings.length
      ? `principles checked: ${result.findings.map((f) => `${f.principle} ${f.passed ? 'ok' : 'FAIL'}${f.response ? ` (response: ${String(f.response).replace(/\s+/g, ' ').slice(0, 60)})` : ''}`).join(', ')}`
      : 'principles checked: none apply';
    appendHistoryEvent(task, 'advisory', checkedLine.slice(0, 400));
    const failed = result.findings.filter((f) => !f.passed);
    if (!failed.length) return null;
    if (result.isDraft) {
      // DRAFT mode: record findings as notes, do not change verdict
      for (const f of failed) {
        appendHistoryEvent(task, 'advisory', `${f.reason}`.slice(0, 400));
      }
      return null;
    }
    // Live mode: needs-work verdict naming the first failed P-number
    const firstFailed = failed[0];
    const reason = `Principle review: ${firstFailed.reason}`;
    task.reviewProvider = 'principle-review';
    recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reason });
    appendHistoryEvent(task, 'needs-work', reason);
    return { succeeded: true, verdict: 'needs-work', blockedReason: reason, reasons: [reason], blockedStage: 'review', factCheckVerdict };
  } catch (e) {
    console.error(`[review] principle review gate errored for ${task && task.id} (non-fatal, continuing): ${e && e.message}`);
    return null;
  }
}

// base: { task, repoRoot, repoRootForCheck, pipelineDir, factCheckVerdict, recordModelOutcome, trimmedImplResponse, verifyDiffFn, findInertFn, findOverlapFn,
// findUndefinedFn, findSkipPathsFn } -> a final review result, or null when the draft goes on to the vote.
function runPreVoteChecks(base) {
  const { task, repoRoot, pipelineDir, factCheckVerdict, recordModelOutcome, verifyDiffFn, findInertFn, findOverlapFn, findUndefinedFn, findSkipPathsFn } = base;
  
  // Plan truncation gate (2026-11-XX, brain-dump): short-circuit drafts that claim "NO CORRECTNESS ISSUES"
  // but contain UNKNOWN hunk verdicts -- a deterministic signal that the reviewer missed truncated hunks.
  // Prevents the 3× burn (plan+implement+review all failing on the same UNKNOWN hunk).
  const truncationGate = applyUnknownHunkGate({ draftText: task.implementResponse || task.planResponse || '', taskId: task.id, pipelineDir });
  if (truncationGate) {
    task.reviewProvider = 'deterministic-truncation-gate';
    recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: truncationGate.blockedReason });
    appendHistoryEvent(task, 'blocked', truncationGate.blockedReason);
    return { succeeded: true, verdict: 'blocked', blockedReason: truncationGate.blockedReason, reasons: [truncationGate.blockedReason], blockedStage: 'review', factCheckVerdict };
  }
  
  const deletionBlock = unnamedDeletionGate(base);
  if (deletionBlock) return deletionBlock;

  const editSetBlock = editSetSyntaxGate(base);
  if (editSetBlock) return editSetBlock;

  const executedVerificationBlock = runExecutedVerificationStage({ task, repoRoot, pipelineDir, verifyDiffFn, recordModelOutcome, factCheckVerdict });
  if (executedVerificationBlock) return executedVerificationBlock;

  const advisoryBlock = runAdvisoryChecks({ task, repoRoot, factCheckVerdict, recordModelOutcome, findInertFn, findOverlapFn, findUndefinedFn, findSkipPathsFn });
  if (advisoryBlock) return advisoryBlock;

  const principleBlock = principleReviewGate(base);
  if (principleBlock) return principleBlock;

  return hitCountGate(base);
}

module.exports = { editSetSyntaxGate, hitCountGate, unnamedDeletionGate, principleReviewGate, runPreVoteChecks };
