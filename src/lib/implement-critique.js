'use strict';

// implement-critique.js -- extracted from src/local-draft.js ([[hub-task-integration]] node-module decompose).

const { buildPlanPrompt, buildImplementPrompt, buildCritiquePrompt, buildRevisionPrompt } = require('../prompts.js');
const { appendHistoryEvent, setHistoryPersistHook } = require('../task-history.js');
const {
  beginDraftAttempt, recordPlan, recordImplement, recordCritique, recordOrient, recordPlanCritique, recordTier, finalizeDraftAttempt,
} = require('../draft-attempt-record.js');
const { providerFor, labelFor, resolveModelProfile } = require('../model-provider.js');
const { getConfig, ensureRegistered } = require('../config.js');
const { resolveSourceName, getRegisteredSource } = require('../task-source-registry.js');
const { symbolCheckBlocks } = require('../candidate-path-grounding.js');
const { usesGroupB } = require('./apply-core.js');
const { parseJsonMaybeFenced } = require('../json-fence.js');
const { selectAbModel } = require('../ab-model-select.js');
const { resolveStrategy } = require('../model-strategies.js');
const { PINNED_NUM_CTX } = require('../gpu-capacity.js');
const { PER_CALL_TIMEOUT_CEILING_MS } = require('../local-client.js');
const { isCandidateFulfillmentSource, refreshCandidateFetchedFiles, isEmptyApprovalSource, isAdvisoryProseSource, parseHarnessQueries, runHarnessSearch, extractCandidateSnippet, distinctiveLine, findEditFarFromAnchor } = require('./harness-search.js');
const { fileGhostDebt } = require('../ghost-debt.js');
const fs = require('fs');
const path = require('path');

// For a Group B source (JSON edits, or the FALSE POSITIVE escape line) the revision must still be that shape. Any other source's
// revision is free-form by design, so it is always kept, exactly as before.
function revisionKeepsAnswerShape(task, revised) {
  if (!usesGroupB(task)) return true;
  const text = String(revised || '').trim();
  if (!text) return false;
  if (text.includes('FALSE POSITIVE')) return true;
  try {
    const parsed = parseJsonMaybeFenced(text);
    return parsed !== null && parsed !== undefined;
  } catch {
    return false;
  }
}

// Advisory pre-filters run before the critique call. Both are best-effort leads for the
// critic, never hard blocks: any failure leaves task.preFilterFlags untouched and the
// critique proceeds unchanged. Flags are deduplicated by type + detail.
function applyAdvisoryPreFilters(task) {
  // Advisory pre-critique fact-check on the IMPLEMENT RESPONSE (brain-dump
  // bd-1788725054994): missingFileCheck (src/draft-file-guard.js -- a pure checkDraft
  // wrapper) flags file paths the draft names that do not exist in the repo and are not
  // its own create targets. Merged into task.preFilterFlags so buildCritiquePrompt
  // surfaces them to the critic as leads. Deliberately NOT a hard block: checkFilePaths
  // over-matches prose/example paths, which is exactly why review-task.js has always
  // treated missing-file as a reviewer hint, never an auto-reject. Best-effort -- any
  // failure leaves task.preFilterFlags untouched and critique proceeds unchanged.
  try {
    const cfg = getConfig();
    const { missing } = require('../draft-file-guard.js').missingFileCheck(
      task.implementResponse || '',
      cfg.repoRoot,
      Array.isArray(cfg.grepAllowedDirs) ? cfg.grepAllowedDirs : [],
    );
    if (Array.isArray(missing) && missing.length) {
      const existing = Array.isArray(task.preFilterFlags) ? task.preFilterFlags : [];
      const seen = new Set(existing.map((f) => `${f.type} ${f.detail}`));
      const added = missing
        .map((p) => ({ type: 'missing-file', detail: p }))
        .filter((f) => !seen.has(`${f.type} ${f.detail}`));
      if (added.length) task.preFilterFlags = [...existing, ...added];
    }
  } catch (err) {
    console.warn('[local-draft] pre-critique missing-file check failed (advisory):', (err && err.message) || err);
  }

  // Advisory find-string uniqueness check (HUB0043): flags edit-mode items whose find
  // string matches 0 times (would fail at apply time) or >1 times (ambiguous target).
  // Same best-effort contract as the missing-file check above -- any failure leaves
  // task.preFilterFlags untouched and critique proceeds unchanged.
  try {
    const findFlags = checkFindStrings(task.implementResponse || '', getConfig().repoRoot);
    if (findFlags.length) {
      const existing = Array.isArray(task.preFilterFlags) ? task.preFilterFlags : [];
      const seen = new Set(existing.map((f) => `${f.type} ${f.detail}`));
      const added = findFlags.filter((f) => !seen.has(`${f.type} ${f.detail}`));
      if (added.length) task.preFilterFlags = [...existing, ...added];
    }
  } catch (err) {
    console.warn('[local-draft] pre-critique find-string check failed (advisory):', (err && err.message) || err);
  }
}

async function runCritiqueAndRevision(task, {
  maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, attempt, recordModelCall,
}) {
  // Deliberate 2026-08-25 data-driven skip, NOT dead weight: advisory-prose sources
  // (observability_review / performance_review et al.) produce short prose verdicts, not
  // code diffs, and critique was a measurable no-op 90.9%/94.9% of the time across
  // 1341+453 real runs (12.2 combined hours) while the same verdict already goes through
  // the full independent majority-vote review immediately after. Full rationale with the
  // measured data: src/local-draft.js:956-974 (this file's pre-extraction home).
  if (isAdvisoryProseSource(resolveSourceName(task))) {
    return;
  }

  // Advisory pre-filters (missing-file and find-string) run as one helper; see applyAdvisoryPreFilters.
  applyAdvisoryPreFilters(task);

  // Test-framework gate (lib/test-framework.js, 2026-10-08): a test file this change CREATES must be written for a framework its package can run. Three
  // TaxHarvest drafts created jest / @testing-library tests in packages that have neither (the frontend has no runner at all); each was dead code that only a
  // hand check caught. Deterministic and precise, so unlike the advisory pre-filters above it blocks the draft BEFORE the critique call, with the exact
  // fix in the feedback the redraft sees. The same files blocked twice in a row downgrade to an advisory, so a false positive can never strand a task.
  // AGENT_MANAGER_TEST_FRAMEWORK_GATE=block|advisory|off.
  try {
    const tfw = require('./test-framework.js');
    const mode = tfw.gateMode();
    if (mode !== 'off') {
      let items = null;
      try { items = parseJsonMaybeFenced(task.implementResponse || ''); } catch { items = null; }
      if (items && !Array.isArray(items)) items = [items];
      const { files, packageText } = tfw.inspectChangeSet(items || []);
      const tfFlags = files.length ? tfw.checkNewTestFiles({ repoRoot: getConfig().repoRoot, files, packageText }) : [];
      if (tfFlags.length) {
        const names = tfFlags.map((f) => f.file).sort();
        const repeat = Array.isArray(task.testFrameworkBlocked) && task.testFrameworkBlocked.join('|') === names.join('|');
        const feedback = tfw.feedbackFor(tfFlags);
        if (mode === 'advisory' || repeat) {
          appendHistoryEvent(task, 'advisory', `test-framework gate (${repeat ? 'same files blocked before, not blocking again' : 'advisory mode'}): ${feedback}`.slice(0, 600));
          delete task.testFrameworkBlocked;
        } else {
          const blockedReason = `Test framework not usable: ${feedback}`.slice(0, 700);
          task.testFrameworkBlocked = names;
          task.critiqueOutcome = 'test-framework-failed';
          task.blockedStage = 'review';
          task.blockedReason = blockedReason;
          task.priorRejectionFeedback = [...(Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : []), blockedReason];
          recordCritique(attempt, { outcome: 'test-framework-failed' });
          appendHistoryEvent(task, 'critique-done', blockedReason);
          return;
        }
      }
    }
  } catch (err) {
    console.warn('[local-draft] test-framework gate failed (advisory):', (err && err.message) || err);
  }

  const critiquePrompt = buildCritiquePrompt(task, task.planResponse, task.implementResponse);
  let startedAt = new Date().toISOString();
  let startMs = Date.now();
  const critiqueResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt: critiquePrompt, think: profileSupportsThink, temperature: 0.4, numPredict: 900, source: task.source, taskId: task.id, stage: 'critique' }), 'critique');
  // Records the critique (and, when triggered, revise) call into model-stats.db -- see
  // runPlanPass's own identical comment for the full incident this closes (2026-09-06,
  // Grimmethy: "We need to fix cost tracking before we can even begin to properly work
  // on this problem").
  if (recordModelCall) {
    recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: critiqueResult, source: task.source, stage: 'critique' });
  }

  // Gate critique-done on a grounding check: for sources whose drafts cite REAL code
  // (deep_dive, or any registered source with its own postImplementCheck), an ungrounded
  // draft must not reach the review queue -- block it right here, before any revise call
  // or degenerate/no-issues assignment. Advisory: a throwing check never blocks a real
  // draft (same contract as the postImplementCheck disposition in runImplementPass).
  {
    const src = resolveSourceName(task);
    const regEntry = getRegisteredSource(src);
    const realFiles = (task.promptContext && Array.isArray(task.promptContext.files))
      ? task.promptContext.files.filter((f) => f && typeof f.content === 'string')
      : [];
    if (realFiles.length > 0 && (src === 'deep_dive' || (regEntry && typeof regEntry.postImplementCheck === 'function'))) {
      let groundingVerdict = null;
      try {
        groundingVerdict = await require('../deep-dive-grounding-check.js').runGroundingCheck(task, task.implementResponse, { call: resolvedLocalCall });
      } catch (e) {
        console.warn('[local-draft] grounding check failed (advisory):', (e && e.message) || e);
      }
      // One correction attempt before an ungrounded draft is blocked (owner 2026-12-20): name the ungrounded citations, ask the
      // model to remove or ground them, re-run the check; only a still-ungrounded revision reaches the single block below.
      if (groundingVerdict && groundingVerdict.verdict === 'ungrounded' && !(regEntry && regEntry.candidateDocFormat && !symbolCheckBlocks())) {
        try {
          const dd = require('../deep-dive-grounding-check.js');
          const fixed = await require('./grounding-correction.js').attemptGroundingCorrection(task.implementResponse, groundingVerdict, {
            callModel: async (prompt) => {
              const t0 = new Date().toISOString(); const ms = Date.now();
              const r = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt, think: profileSupportsThink, temperature: 0.2, numPredict: 1400, source: task.source, taskId: task.id, stage: 'revise' }), 'revise');
              if (recordModelCall) recordModelCall({ taskId: task.id, model: labelFor(task), startedAt: t0, latencyMs: Date.now() - ms, result: r, source: task.source, stage: 'revise' });
              return r;
            },
            recheck: (text) => dd.runGroundingCheck(task, text, { call: resolvedLocalCall }),
            keepsShape: (text) => revisionKeepsAnswerShape(task, text),
          });
          if (fixed.revised) {
            task.implementResponse = fixed.revised;
            appendHistoryEvent(task, 'advisory', `grounding correction: one revision asked to remove or ground the cited names; recheck ${fixed.verdict && fixed.verdict.verdict === 'ungrounded' ? 'still ungrounded' : 'passed'}`);
          }
          groundingVerdict = fixed.verdict;
        } catch (e) {
          if (require('../gpu-guard.js').isForgePause(e)) throw e;
          console.warn('[local-draft] grounding correction failed (advisory):', (e && e.message) || e);
        }
      }
      // The generic check below was written for deep_dive write-ups. On the arch candidate
      // generators (candidateDocFormat: arch_discovery/arch_import) it hard-blocked real drafts:
      // it greps backticked filenames (`legalContent.tsx` -- TS imports omit the extension, so
      // ".tsx" never appears in any file's content) and proposed class-shaped names against the
      // fetched content (2026-09-19, PF arch-discovery-community-1). Same decision as their own
      // postImplementCheck symbol check: warn (task.groundingWarnings -> the review votes), don't
      // block. AGENT_MANAGER_SYMBOL_CHECK_BLOCKING=true restores the block.
      if (groundingVerdict && groundingVerdict.verdict === 'ungrounded'
          && regEntry && regEntry.candidateDocFormat && !symbolCheckBlocks()) {
        const warning = `critique-time grounding check could not verify: ${String(groundingVerdict.reason || '(no detail)').slice(0, 250)}`;
        task.groundingWarnings = [...(Array.isArray(task.groundingWarnings) ? task.groundingWarnings : []), warning].slice(0, 10);
        appendHistoryEvent(task, 'grounding-warning', warning.slice(0, 300));
      } else if (groundingVerdict && groundingVerdict.verdict === 'ungrounded') {
        const blockedReason = `Ungrounded draft: ${String(groundingVerdict.reason || '(no detail)')}`.slice(0, 500);
        task.critiqueOutcome = 'grounding-failed';
        task.blockedStage = 'review';
        task.blockedReason = blockedReason;
        // Stochastic harness gate, not a genuine reviewer rejection -- see local-draft.js's
        // sibling postImplementCheck gate for the full reasoning; this is its other real
        // site (moved here from local-draft.js by the #226 decompose).
        task.reviewInconclusive = true;
        task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
        task.priorRejectionFeedback.push(blockedReason);
        recordCritique(attempt, { outcome: 'grounding-failed' });
        appendHistoryEvent(task, 'critique-done', blockedReason);
        return;
      }
    }
  }

  // task.critiqueOutcome is a STRING enum, NOT an object: it has no `.facts` property.
  // The only values it ever holds are the four outcome literals assigned just below
  // ('no-issues' | 'grounding-failed' | 'critique-degenerate' | 'issues-flagged').
  // Structured findings live in a SEPARATE field -- task.preFilterFlags (an
  // Array<{ type: string, detail: string }>, populated by the pre-filter fact-check
  // and the missingFileCheck advisory above) -- NOT on critiqueOutcome itself.
  /** @type {'no-issues'|'grounding-failed'|'critique-degenerate'|'issues-flagged'} */
  if (critiqueResult.degenerate) {
    task.critiqueOutcome = 'critique-degenerate';
    // 2026-09 (degenerate-as-skip): a degenerate critique response is a FAILURE of the
    // critic call, not a completed critique pass -- falling through to the shared
    // recordCritique() / 'critique-done' tail made it look like a pass signal downstream.
    // Mirror the advisory-prose early-return above: mark the outcome, log the skip, and
    // stop before the shared recordCritique / 'critique-done' tail.
    //
    // 2026-09-16 (degenerate-as-block, supersedes skip): skipping only stopped the
    // pass SIGNAL -- the draft still flowed on to the review vote un-critiqued, i.e. a
    // rubber-stamp (the flagged COMPLETED 5/6/8/11/12/14/20/22 cohort). So like the
    // grounding-failed branch above, this stamps blockedStage/blockedReason (which
    // local-draft.js's post-critique `if (task.blockedStage)` disposal turns into
    // `{ succeeded: true, blocked: true }` BEFORE concludeDraft, so it never reaches
    // the review queue) and files the recurring "degenerate draft" failure class via
    // ghost-debt.js -- deduped by failure signature on the concept timeline instead of
    // silently shipping. fileGhostDebt is best-effort and never throws (see its header:
    // a telemetry write must never break a draft), so it is safe to call inline.
    task.blockedStage = 'critique';
    task.blockedReason = `Critique call degenerate (${String(critiqueResult.degenerate || 'unspecified')}) -- the draft never received a real critique pass; blocking rather than rubber-stamping it into review`.slice(0, 500);
    appendHistoryEvent(task, 'critique-skipped', 'degenerate model response -- not a pass signal');
    appendHistoryEvent(task, 'blocked', task.blockedReason);
    try {
      const { pipelineDir } = getConfig();
      if (pipelineDir) {
        fileGhostDebt({ task, reasonText: task.blockedReason, site: 'implement-critique:critique-degenerate', pipelineDir });
      }
    } catch { /* best-effort -- a ghost-debt filing must never break the draft block path */ }
    return;
  }
  if (critiqueResult.response.trim() === 'NO ISSUES FOUND') {
    task.critiqueOutcome = 'no-issues';
  } else {
    task.critiqueOutcome = 'issues-flagged';
    // 2026-08-24 (pipeline hardening): only the OUTCOME enum used to survive past this
    // function -- the actual critique text was discarded the moment the revision call
    // finished, so review-task.js's buildVerdictPrompt had no way to show a reviewer
    // what the critique actually found, even when a revision WAS applied and the
    // reviewer might want to verify it really addressed those specific points.
    task.critiqueText = critiqueResult.response;
    const revisePrompt = buildRevisionPrompt(task);
    startedAt = new Date().toISOString();
    startMs = Date.now();
    let reviseResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt: revisePrompt, think: profileSupportsThink, temperature: 0.4, numPredict: 1400, source: task.source, taskId: task.id, stage: 'revise' }), 'revise');
    if (recordModelCall) {
      recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: reviseResult, source: task.source, stage: 'revise' });
    }
    // Degenerate revision: exactly ONE bounded retry through the same local call. A clean retry is used below;
    // a degenerate retry is handled by the unresolved branch at the end of this block.
    if (reviseResult.degenerate) {
      appendHistoryEvent(task, 'advisory', 'revision degenerate -- retrying revision once');
      startedAt = new Date().toISOString();
      startMs = Date.now();
      reviseResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt: revisePrompt, think: profileSupportsThink, temperature: 0.4, numPredict: 1400, source: task.source, taskId: task.id, stage: 'revise' }), 'revise');
      if (recordModelCall) {
        recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: reviseResult, source: task.source, stage: 'revise' });
      }
    }
    // A revision that is not the answer SHAPE this source requires is not a revision. PF function-length-fix-ac-3 (2026-09-20): the
    // critique correctly spotted a curly-vs-straight quote mismatch, and the revise call answered with commentary about it ("The critique
    // flags a mismatch...") instead of the corrected edits; that prose replaced the draft, review's deterministic gate rejected it as
    // meta-commentary, and all three redrafts died the same way (21 agent-manager tasks have hit the same gate). Keep the original.
    const revised = reviseResult.response;
    if (!reviseResult.degenerate && revisionKeepsAnswerShape(task, revised)) {
      task.implementResponse = revised;
      task.revisionApplied = true;
    } else if (!reviseResult.degenerate) {
      task.revisionDiscarded = true;
      appendHistoryEvent(task, 'advisory', `critique revision discarded: not valid edits (${String(revised || '').trim().slice(0, 80).replace(/\s+/g, ' ')}...) -- kept the original draft`);
    }
    if (reviseResult.degenerate) {
      // Both the first revision and its one retry came back degenerate. The original draft is still kept (a working draft is not
      // lost to a bad revision call), but the critique findings are NOT silently passed on: they are marked unresolved on the task
      // and the attempt record, and a history event says so, so review can see the draft was never revised.
      task.critiqueUnresolved = true;
      task.critiqueUnresolvedReason = 'critique findings not applied: both revision attempts came back degenerate';
      appendHistoryEvent(task, 'advisory', 'critique findings UNRESOLVED: both revision attempts came back degenerate -- original draft kept, not revised');
    }
  }
  if (await recheckFinalEdits(task, { maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, attempt, recordModelCall })) return;
  recordCritique(attempt, { outcome: task.critiqueOutcome, revised: !!task.revisionApplied, unresolved: !!task.critiqueUnresolved });
  appendHistoryEvent(task, 'critique-done', task.revisionApplied ? `${task.critiqueOutcome}, revised` : task.critiqueOutcome);
}

// Hard re-check of the FINAL edit set (lib/find-recheck.js + lib/edit-set-syntax.js, 2026-10-08, TaxHarvest AC-271): the pre-critique find-string check is
// advisory and the critique's revision replaces the edit set unchecked, so an invented `find` (or an edit that leaves a file unparsable) used to reach
// review and fail at apply -- or worse, reach pending-merge. Replays the edits in apply order and checks (1) every find matches exactly once and (2) every
// created/edited .py/.js/.json/.ts/.tsx file still parses. On a problem it makes ONE bounded fix call that shows the real lines, and if that still fails
// blocks the draft with the same feedback for the redraft. The same problem twice in a row, and advisory mode, record an advisory instead.
// AGENT_MANAGER_FIND_RECHECK / AGENT_MANAGER_EDIT_SYNTAX_GATE = block|advisory|off. Returns true when the draft was blocked.
async function recheckFinalEdits(task, { maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, attempt, recordModelCall }) {
  try {
    if (!usesGroupB(task)) return false;
    const fr = require('./find-recheck.js');
    const es = require('./edit-set-syntax.js');
    const findMode = fr.recheckMode();
    const synMode = es.syntaxGateMode();
    if (findMode === 'off' && synMode === 'off') return false;
    const parse = (text) => { try { const v = parseJsonMaybeFenced(text || ''); return v ? (Array.isArray(v) ? v : [v]) : null; } catch { return null; } };
    const repoRoot = getConfig().repoRoot;
    // -> null when the set is sound, else { kind, mode, feedback, sig, count }; the syntax report rides along for the task stamp.
    const problemsOf = (items) => {
      const sim = fr.simulateEditsDetailed(items, repoRoot);
      if (findMode !== 'off' && sim.flags.length) return { kind: 'find', mode: findMode, feedback: fr.feedbackFor(sim.flags), sig: `find|${fr.signatureOf(sim.flags)}`, count: sim.flags.length };
      if (synMode === 'off' || sim.flags.length) return { none: true, syntax: null };
      const syn = es.checkEditSetSyntax(items, repoRoot, { detailed: sim });
      if (syn.failed.length) return { kind: 'syntax', mode: synMode, feedback: es.syntaxFeedbackFor(syn.failed), sig: `syntax|${es.syntaxSignature(syn.failed)}`, count: syn.failed.length, syntax: syn };
      return { none: true, syntax: syn };
    };
    const stamp = (syn) => {
      if (!syn) return;
      task.editSetSyntax = { at: new Date().toISOString(), checked: syn.checked, skipped: syn.skipped, failed: syn.failed.map((f) => f.file), preexisting: syn.preexisting };
    };
    const items = parse(task.implementResponse);
    if (!items) return false;
    const first = problemsOf(items);
    if (first.none) { stamp(first.syntax); return false; }
    const repeat = task.findRecheckBlocked === first.sig;
    if (first.mode === 'advisory') {
      appendHistoryEvent(task, 'advisory', `${first.kind === 'syntax' ? 'edit-set syntax' : 'find-string'} recheck (advisory mode): ${first.feedback}`.slice(0, 600));
      delete task.findRecheckBlocked;
      return false;
    }
    if (repeat) appendHistoryEvent(task, 'advisory', `${first.kind === 'syntax' ? 'edit-set syntax' : 'find-string'} recheck (same failure blocked before, blocking again -- no fix call): ${first.feedback}`.slice(0, 600));
    if (!repeat && typeof resolvedLocalCall === 'function') {
      const prompt = [
        first.kind === 'syntax'
          ? 'The edit set below leaves a file that DOES NOT PARSE after it is applied, so it would break the module.'
          : 'The edit set below CANNOT be applied: apply requires every `find` to match the real file EXACTLY ONCE, in order.',
        '', 'ORIGINAL TASK PLAN:', String(task.planResponse || '').slice(0, 3000),
        '', 'CURRENT EDIT SET:', String(task.implementResponse || '').slice(0, 9000),
        '', first.kind === 'syntax' ? 'WHAT WILL BREAK (with the lines of the resulting file):' : 'WHAT WILL FAIL (with the real nearby lines):', first.feedback,
        '', 'Return the corrected edit set ONLY, as the same JSON array, with every `find` copied character for character from the real lines. Do not add commentary.',
      ].join('\n');
      const startedAt = new Date().toISOString();
      const startMs = Date.now();
      const fixResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt, think: profileSupportsThink, temperature: 0.2, numPredict: 1400, source: task.source, taskId: task.id, stage: 'revise' }), 'revise');
      if (recordModelCall) recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: fixResult, source: task.source, stage: 'revise' });
      const fixed = fixResult && !fixResult.degenerate ? fixResult.response : null;
      if (fixed && revisionKeepsAnswerShape(task, fixed)) {
        const fixedItems = parse(fixed);
        const again = fixedItems ? problemsOf(fixedItems) : null;
        if (again && again.none) {
          task.implementResponse = fixed;
          task.revisionApplied = true;
          delete task.findRecheckBlocked;
          stamp(again.syntax);
          appendHistoryEvent(task, 'advisory', `${first.kind === 'syntax' ? 'edit-set syntax' : 'find-string'} recheck: ${first.count} failing item(s) corrected by one bounded fix call`);
          return false;
        }
      }
    }
    const blockedReason = (first.kind === 'syntax' ? `Edit set would leave a file that does not parse: ${first.feedback}` : `Edit set would not apply: ${first.feedback}`).slice(0, 900);
    task.findRecheckBlocked = first.sig;
    task.critiqueOutcome = first.kind === 'syntax' ? 'edit-syntax-failed' : 'find-recheck-failed';
    task.blockedStage = 'review';
    task.blockedReason = blockedReason;
    task.priorRejectionFeedback = [...(Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : []), blockedReason];
    try { recordCritique(attempt, { outcome: task.critiqueOutcome }); } catch { /* telemetry must not turn a block into a pass */ }
    appendHistoryEvent(task, 'critique-done', blockedReason);
    return true;
  } catch (err) {
    console.warn('[local-draft] edit-set recheck failed (advisory):', (err && err.message) || err);
    return false;
  }
}

// Sources whose implement pass writes a full report over an evidence blob with a tiny plan.
const WHOLE_DOC_REPORT_SOURCES = new Set(['pipeline_forensics', 'pipeline_debrief']);

function computeImplementBudget(task, implPrompt) {
  // A fixedLiterals task must reproduce that content verbatim, character for
  // character, inside a JSON string value -- JSON-string-escaping alone (every
  // newline becomes a literal \n) inflates the character count well above the raw
  // source, and generation is token-bounded, not character-bounded. The flat 1400
  // cap silently truncated mid-file on a real 190-line fixedLiterals task (confirmed
  // live 2026-08-14: a 6135-char literal, escaping to ~6900 JSON chars, cut off at
  // 5024 chars of output -- caught downstream as "Unterminated string in JSON", not
  // as the token-budget problem it actually was). ~3 chars/token is a conservative
  // (i.e. UNDER-estimating true token count, so this errs toward too much budget
  // rather than too little) ratio for English/code mixed text; the 2x multiplier
  // covers JSON-escaping overhead plus the surrounding {"mode":...,"content":...}
  // envelope. Floor keeps the original 1400 for every task that never had this
  // problem; ceiling bounds worst-case latency/cost for a pathologically large task.
  const fixedLiteralsChars = (task.promptContext && Array.isArray(task.promptContext.fixedLiterals))
    ? task.promptContext.fixedLiterals.reduce((sum, lit) => sum + (lit.content ? lit.content.length : 0), 0)
    : 0;
  const hasFixedLiterals = fixedLiteralsChars > 0;
  // Non-fixedLiterals tasks still run think:true below, so the same starvation this
  // comment block documents for fixedLiterals (reasoning trace consuming the budget
  // before real output is produced) applies to them too -- 1400 was too tight even
  // before accounting for a thinking trace. A flat 2800 floor (tried live 2026-08-16)
  // cleared small/medium tasks but still truncated large multi-file ones -- a
  // 4912-char plan (8 files: chat-server.js, tool-registry.js, priority-scheduler.js,
  // agent-manager.js, ChatPopup.tsx, ToolTogglePanel.tsx, useChatSocket.ts, plus
  // message-protocol.js) cut off after only 1 of 8 files at 4061 output chars, and a
  // 2155-char plan cut off mid-function at 3088 chars. Scaling by plan size (same
  // principle as the fixedLiterals content-derived floor above, just keyed off the
  // plan instead of literal content since there's no literal to measure) tracks task
  // complexity better than either flat number: a plan enumerating many files/steps is
  // the leading signal for how much output the implement pass will need. ~2 chars of
  // plan per token of implement output is calibrated to comfortably clear both
  // real-world cutoffs above; floor keeps the 2800 that already worked for
  // small/medium tasks, ceiling bounds worst-case latency/cost.
  const planChars = (task.planResponse || '').length;
  // product_spec (confirmed live 2026-08-20, romance-plugin's first bootstrap run):
  // this source's implement pass produces a whole standalone document (entities,
  // relationships, a state machine, an API table, decisions) rather than a bounded
  // code diff -- the SAME planChars*2 scaling that comfortably covers "8 files changed"
  // for a code task genuinely undershoots "write the full spec," and got caught mid-
  // document by review's truncation check (correctly -- the alternative is a silently
  // incomplete spec landing as though it were complete). Every OTHER Group B source's
  // output is bounded by how much of an existing file it's allowed to touch; a spec
  // doc has no such natural ceiling, so it gets a higher one instead of the shared
  // 8000-token cap "bounds worst-case latency/cost" default.
  // backlog_decomposition (2026-08-20): same "whole document, no natural ceiling"
  // class as product_spec right above -- its implement pass writes MULTIPLE full
  // AC-NNN candidate write-ups (Problem/Solution/Benefits each) in one call, easily
  // exceeding what a single code diff needs. product_spec_outline (2026-08-30) is the
  // brownfield analogue of backlog_decomposition -- it writes the same multi-candidate
  // AC-NNN block list -- so it belongs in the same higher-ceiling class.
  // pipeline_forensics (2026-09-01): the same "whole document, no natural ceiling" class
  // as product_spec -- its implement pass writes a full ranked root-cause report (RANKING /
  // CONTRAST / RECOMMENDED FIX). But its PLAN is deliberately tiny (2-3 `QUERY:` lines), so
  // the planChars*2 floor lands on 2800 -- and think:true then spends that entire budget on
  // the reasoning trace, emitting zero final content (confirmed live on the first real run:
  // eval_count 2800, implementResponse empty). Its "how much output" signal is the evidence
  // blob, not the plan, so it gets its own higher floor plus the 16000 ceiling.
  // pipeline_debrief (2026-09-06): the identical shape -- a full What/So-What/Now-What
  // report over an evidence blob (debrief-bundle.js), tiny plan. Confirmed live: 2 real
  // debrief tasks blocked "Plan pass degenerate: truncated"/"Implement pass degenerate:
  // truncated" back to back, one of them AFTER its plan pass succeeded -- the implement
  // pass alone still exhausted the un-widened 2800 floor. Belongs in this class for the
  // exact reason pipeline_forensics does.
  const isWholeDocReport = WHOLE_DOC_REPORT_SOURCES.has(task.source);
  // change_review (2026-09-19, ghost-in-the-machine retroactive audit of the blocked/
  // bucket): the SAME "how much output" signal is the evidence blob, not the plan" shape
  // pipeline_forensics/pipeline_debrief already document above -- its implement pass must
  // walk every hunk of task.promptContext.unitDiff and write a full per-hunk verdict, but
  // that diff is not reflected in planChars at all (change-review.js's own PART 1 plan
  // pass is a short hunk-classification list, not sized to the diff). Confirmed live:
  // change-review-7eecbfa (15057-char diff) and change-review-b8a6f21 (12202-char diff)
  // both hit a 0-char PLAN (the same think:true-eats-the-budget starvation the forensics
  // comment above describes) which collapsed their implement floor to the un-widened 2800,
  // and both then got blocked/exhausted for a review "truncated mid-sentence" -- an
  // unwinnable loop identical in shape to the forensics one, just never given the same fix.
  const isChangeReview = task.source === 'change_review';
  const implNumPredictCeiling = (task.source === 'product_spec' || task.source === 'backlog_decomposition' || task.source === 'product_spec_outline' || isWholeDocReport || isChangeReview) ? 16000 : 8000;
  const unitDiffChars = isChangeReview ? ((task.promptContext && task.promptContext.unitDiff) || '').length : 0;
  // Only above the same 10000-char threshold deterministic-extract.js's computePlanNumPredict
  // uses for the identical reason -- a smaller change_review diff already clears the normal
  // planChars*2 floor below just fine and doesn't need the wider budget.
  const forensicsFloor = isWholeDocReport
    ? Math.max(6000, Math.ceil(((task.promptContext && task.promptContext.evidenceText) || '').length / 8))
    : (isChangeReview && unitDiffChars > 10000)
      ? Math.max(6000, Math.ceil(unitDiffChars / 3))
      : 2800;
  const implNumPredict = hasFixedLiterals
    ? Math.min(implNumPredictCeiling, Math.max(1400, fixedLiteralsChars))
    : Math.min(implNumPredictCeiling, Math.max(forensicsFloor, planChars * 2));
  // think:false when fixedLiterals are present -- num_predict is a cap on TOTAL
  // generated tokens, thinking trace included, so a "think" pass spent reasoning
  // about a plain transcription task eats directly into the same budget the actual
  // output needs. Confirmed live 2026-08-14: raising numPredict from 1400 to 2908
  // for a 4362-char fixedLiterals task STILL truncated at exactly the same char
  // count as the too-small budget before it -- the extra room was being consumed by
  // reasoning, not reaching the output at all. There is nothing to reason about when
  // the task is "copy this exact block character-for-character" -- skip thinking
  // entirely and hand the full budget to the transcription itself.
  //
  // num_ctx must cover prompt + thinking trace + output together, not just output --
  // the 8192 callOnce default was sized for the old flat 1400 numPredict, so scaling
  // numPredict up to 8000 without also raising this would let the context window
  // itself truncate (silently dropping the oldest prompt tokens, e.g. the task
  // instructions) before generation even gets to use the larger output budget. Model
  // supports up to 262144 (`ollama show ornith:35b`), so there's ample headroom;
  // ~3 chars/token for the prompt (same conservative ratio used above) plus the full
  // output budget plus a fixed margin for the thinking trace.
  //
  // FLOOR at PINNED_NUM_CTX (2026-08-31): Ollama fully reloads the model on ANY num_ctx
  // change (~55-100s for the 27B). This value used to vary per-prompt and usually landed
  // on the 8192 floor -- so every draft flipped num_ctx away from the plan pass's and the
  // Chat tool-loop's PINNED_NUM_CTX and paid a reload, WHILE HOLDING the single-flight GPU
  // lock. Confirmed live as the cause of `flock -w 600` lock-acquisition timeouts under
  // 3-way lane contention (worker-1 + worker-reasoning + reviewer), which requeued adhoc
  // drafts indefinitely. Raising the floor to PINNED_NUM_CTX makes the normal case a
  // single stable value shared with every other local-model call -> no reload. The
  // computed need is almost always below the floor anyway; only the whole-document
  // sources (product_spec family, implNumPredict up to 16000) still grow past it, and a
  // one-time reload there beats a truncated spec.
  // 2026-09-20: PINNED_NUM_CTX is now large enough (49152) for every source's implement pass, so this is always the one pinned value.
  const implNumCtx = PINNED_NUM_CTX;
  // Several sources' implement prompts explicitly tell the local model to output the empty
  // string when nothing genuinely applies (see prompts.js) -- an empty response from
  // them is a valid, intended answer, not a failed call, so the degenerate-output
  // detector's 'empty' check must not fire for them (see local-client.js's call()
  // comment for the live-confirmed backlog this caused). The candidateFulfillment
  // ones (arch_review/arch_import_review/observability_fix/performance_fix/
  // backlog_fulfillment/...) are grounded in real fetched file content and explicitly
  // told to output empty rather than fabricate a find/replace when the named file(s)
  // couldn't be read -- a legitimate, expected outcome, same reasoning as arch_import's
  // own empty-on-no-match case. isEmptyApprovalSource() reads this straight off each
  // source's own registerTaskSource() entry now (see its own comment above) instead of
  // a hardcoded array.
  const allowEmptyImplement = isEmptyApprovalSource(task.source);
  // pipeline_forensics: the implement prompt's METHOD section already forces explicit
  // step-by-step reasoning INTO the report itself (a counterfactual line per ranked cause,
  // the contrast paragraph). qwen3 think:true then runs a SECOND full reasoning pass
  // first and, on a task this analytically heavy against ~26KB of evidence, spends the
  // entire num_predict budget inside <think> -- emitting an empty final answer. Confirmed
  // live 2026-09-01: 3 consecutive attempts, ~166s eval each, implementResponse empty
  // every time (this is the same "reasoning trace eats the budget" starvation the
  // fixedLiterals branch above already fixes by disabling think). Hand the whole budget
  // to the report.
  // pipeline_debrief (2026-09-06): same shape -- its METHOD section forces the same kind
  // of explicit reasoning into the report (per-item counterfactual-style Why:, the
  // survivorship-bias check), same evidence-blob size class. Confirmed live: 2 real
  // debrief tasks hit "degenerate: truncated" (doneReason 'length') back to back,
  // including one whose PLAN pass had already succeeded -- the implement pass alone still
  // burned its entire budget on a redundant think trace.
  const implNoThink = hasFixedLiterals || task.source === 'pipeline_forensics' || task.source === 'pipeline_debrief';
  return {
    hasFixedLiterals,
    implNoThink,
    implNumPredict,
    implNumCtx,
    allowEmptyImplement,
    // evalTokCap / latencyMsCap (2026-09-08): hard ceilings on the implement pass's
    // token generation and wall-clock latency, exposed alongside the token/context
    // budgets above. Inert for the local-call path (callImplementModel destructures only
    // the five fields it consumes), but present on the budget object so downstream
    // consumers (retry routing, attempt recording) can read a single cap source.
    evalTokCap: 1000,
    latencyMsCap: 20000,
  };
}

// The project's real test conventions (lib/test-framework.js), appended to an implement prompt when the task concerns tests. Never throws.
function withTestConventions(task, prompt) {
  try {
    const { extractDeclaredTargets } = require('../adhoc-diff-sanity.js');
    const tfw = require('./test-framework.js');
    const files = new Set(extractDeclaredTargets(task, task.planResponse || ''));
    const pf = task.promptContext && task.promptContext.files;
    if (Array.isArray(pf)) for (const f of pf) { const p = typeof f === 'string' ? f : f && f.path; if (p) files.add(p); }
    const block = tfw.testConventionsBlock(getConfig().repoRoot, task, [...files]);
    return block ? `${prompt}\n\n${block}` : prompt;
  } catch { return prompt; }
}

async function callImplementModel(task, ctx, { recordModelCall, implPrompt: baseImplPrompt, budget }) {
  const implPrompt = withTestConventions(task, baseImplPrompt);
  const { maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink } = ctx;
  const { hasFixedLiterals, implNoThink, implNumPredict, implNumCtx, allowEmptyImplement } = budget;
  const implStartedAt = new Date().toISOString();
  const implStartMs = Date.now();
  // A/B candidate selection for the implement pass ONLY (2026-08-19, port of
  // local-worker.ps1's Select-AbModel -- see ab-model-select.js's own header for why
  // this had zero real callers on Linux until now). LOCAL_AB_MODELS is a
  // comma-separated list, each entry either a bare Ollama model tag, a
  // model-strategies.js registry name, or a "claude:<model>" entry (new: this is the
  // extension that lets an A/B run directly compare a local model against Claude,
  // not just two local models). Empty/single-entry list -> selectAbModel returns null
  // -> abModel stays null -> falls through to resolvedLocalCall exactly as before,
  // the same backward-compatibility guarantee model-strategies.js's own resolveStrategy()
  // already promises. When abModel IS set, it deliberately overrides providerFor(task)'s
  // normal tier-based routing rather than deferring to it -- the whole point of a
  // cross-provider A/B entry is to run BOTH sides against the same real tasks
  // regardless of which tier/provider that task would have used by default.
  const abCandidates = (process.env.LOCAL_AB_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const abCandidateName = selectAbModel(task.id, abCandidates);
  const abStrategy = abCandidateName ? resolveStrategy(abCandidateName) : null;
  const abModel = abStrategy ? abStrategy.model : null;

  let implResult;
  if (abModel && abModel.startsWith('claude:')) {
    const { call: abClaudeCall } = require('../claude-client.js');
    // Never local -- a claude: A/B candidate never touches the local GPU, so no lock.
    implResult = await abClaudeCall({ prompt: implPrompt, model: abModel.slice('claude:'.length), maxTurns: 1, permissionMode: 'dontAsk' });
  } else if (abModel) {
    const { call: abLocalCall } = require('../local-client.js');
    // Always local -- this branch only exists because abModel resolved to a bare
    // Ollama tag, not a "claude:" one, so it always needs the real lock (unlike
    // resolvedCallIsLocal above, this doesn't depend on whether localCall was
    // test-injected, since this branch never calls resolvedLocalCall at all).
    implResult = await maybeLocked(true, () => abLocalCall({
      prompt: implPrompt,
      think: abStrategy.think != null ? abStrategy.think : !hasFixedLiterals,
      temperature: abStrategy.temperature != null ? abStrategy.temperature : 0.4,
      numPredict: abStrategy.numPredict != null ? abStrategy.numPredict : implNumPredict,
      numCtx: implNumCtx,
      allowEmpty: allowEmptyImplement,
      model: abModel,
    }), 'implement');
  } else {
    implResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt: implPrompt, think: profileSupportsThink && !implNoThink, temperature: 0.4, numPredict: implNumPredict, numCtx: implNumCtx, allowEmpty: allowEmptyImplement, source: task.source, taskId: task.id, stage: 'implement' }), 'implement');
  }

  // Records this implement-pass call into model-stats.db (powers the dashboard's
  // Models tab) and stamps task.abCallId so a later outcome (review verdict, watchdog
  // requeue) can be joined back to this same row -- port of local-worker.ps1's own
  // record-call-after-implement placement. Confirmed live 2026-08-14: model-stats.db
  // was never created at all (better-sqlite3, the dependency model-stats-db.js needs,
  // wasn't installed -- `npm install` had simply never been run on this Linux install),
  // AND this instrumentation itself had never been ported here regardless.
  task.abCallId = recordModelCall({
    taskId: task.id,
    // Reflects whichever backend actually served this call -- was hardcoded
    // 'ornith' from before model-provider.js's per-task-source routing existed,
    // which would have silently mislabeled every Claude-served call as the local model in
    // model-stats.db (the Models tab's own data source) the moment that routing
    // was used for anything. abModel (when an A/B candidate was actually selected)
    // takes precedence over labelFor(task) the same way it took precedence over
    // resolvedLocalCall above -- labelFor(task) only knows about providerFor(task)'s
    // normal tier routing, not this call's deliberate override of it.
    model: abModel || labelFor(task),
    candidates: abCandidates.length > 1 ? abCandidates.join(',') : null,
    startedAt: implStartedAt,
    latencyMs: Date.now() - implStartMs,
    result: implResult,
    // source (2026-09-06, Grimmethy: "We need to fix cost tracking before we can even
    // begin to properly work on this problem" -- an efficiency analysis found every
    // per-source cost/degenerate-rate breakdown was blind, because this call never
    // passed it: 705 of 797 real model_calls rows in a 48h sample had source=NULL,
    // forcing every prior analysis to guess a source from the task_id string instead of
    // reading the real field this row already had access to).
    source: task.source,
    stage: 'implement',
  });
  // Stamped onto the task itself (not just recorded into model-stats.db, which
  // apply-task.js has no access path back to via just task.abCallId) so its commit
  // message can attribute Co-Authored-By to whichever backend actually drafted the
  // change instead of always crediting the local model -- see apply-task.js's own comment.
  task.draftModel = abModel || labelFor(task.source);
  return implResult;
}

// Deterministic find-string uniqueness check for Group B edit items.
// Mirrors src/apply-group-b.js applyOneChange's matchCount logic: 0 → not found, >1 → ambiguous.
// Returns [] on parse failure or non-array; skips create/delete items and missing files.
function checkFindStrings(implementResponse, repoRoot) {
  let items;
  try {
    items = parseJsonMaybeFenced(implementResponse);
  } catch {
    return [];
  }
  if (!items) return [];
  if (!Array.isArray(items)) items = [items];
  const flags = [];
  for (const item of items) {
    if (!item || item.mode !== 'edit') continue;
    if (typeof item.find !== 'string' || item.find === '') continue;
    if (!item.file) continue;
    const resolved = path.resolve(repoRoot, item.file);
    if (!fs.existsSync(resolved)) continue;
    const text = fs.readFileSync(resolved, 'utf8');
    const matchCount = text.split(item.find).length - 1;
    if (matchCount === 0) {
      flags.push({ type: 'find_not_found', detail: `find string not found in ${item.file}` });
    } else if (matchCount > 1) {
      flags.push({ type: 'find_ambiguous', detail: `find string matches ${matchCount} times in ${item.file} (ambiguous)` });
    }
  }
  return flags;
}

module.exports = { withTestConventions, recheckFinalEdits, revisionKeepsAnswerShape, runCritiqueAndRevision, computeImplementBudget, callImplementModel, checkFindStrings, applyAdvisoryPreFilters };
