'use strict';

// Draft step: runs a claimed task through plan -> implement -> critique -> (revision)
// against the local model, then files the result into queue/review/ (success) or
// queue/blocked/ (degenerate response at any pass). No file-moving is done here -- the
// caller (local-worker.sh) owns claim/move, same division of labor as apply-task.js vs.
// apply-task.sh.
//
// This is a straight port of the plan/implement/critique/revision sequence in
// src/local-worker.ps1 (the only place that logic previously existed), trimmed to the
// domains actually reachable from task-domains.json (deep_dive, project_search,
// brain_dump_sort, secondbrain, default, adhoc) -- arch_discovery/arch_import's extra
// structural-check pass (arch-discovery-structcheck.js) is deliberately NOT ported here
// since neither domain is wired up outside the Windows path yet.
//
// project_search also needs the harness-fetch step local-worker.ps1 runs BETWEEN plan and
// implement (real GitHub/Hugging Face search results for the queries the plan pass
// proposed, via project-search-fetch.js) -- missed on the first pass of this port.
// Confirmed live 2026-08-14: without it, task.promptContext.searchResults stayed
// `undefined` for every project_search draft, and the local model -- explicitly told "write 0 to N
// findings from the REAL results above -- do not invent a project that is not listed" --
// responded by inventing well-known project names from its own training data instead
// (one draft's own text: "actual web search tools are not available in this interface"),
// in the wrong format besides (not the required `### PROJECT: name` blocks), so
// apply-group-a.js's parser found zero real findings in EVERY one of 17+ completed
// project_search tasks despite several genuinely listing real-sounding projects.
//
// CLI: node local-draft.js <draft.json>
// Writes ONE line of JSON to stdout:
//   { succeeded: true, blocked: false }
//   { succeeded: true, blocked: false, needsClarification: true }
//   { succeeded: true, blocked: true, blockedReason: '...', blockedStage?: '...' }
//   { succeeded: false, reason: '...' }
// The caller re-reads the (possibly mutated) task file from disk afterward -- this script
// writes the updated task JSON back to the SAME path it was given, in place, exactly like
// apply-task.js leaves file-moving to its own caller.

const { namedFileSizes, stackedFileReader } = require('./named-file-sizes.js');
const fs = require('fs');
const path = require('path');
const { buildPlanPrompt, buildImplementPrompt, buildCritiquePrompt, buildRevisionPrompt } = require('./prompts.js');
const { buildPlanGrounding } = require('./plan-grounding.js');
const { requestLines, citedLineProblem, preparePlanPrompt, sendBackPrompt, enforcePrinciples, stripPrinciplesSection, passesGate, readPrinciples, parsePrinciplesSection, plannedNewNonRustModules, taskNamedNewModules } = require('./plan-principles.js');
const { NOT_A_PLAN_NOTE } = require('./plan-reply.js');
const { recordPlanCall } = require('./plan-call-record.js');
const { buildHubStatusGrounding } = require('./hub-status-grounding.js');
const { resolveAcceptanceCriteria, parseCriteriaBlock } = require('./acceptance-criteria.js');
const { exactPatchOf, parkIfHeldExactPatch } = require('./lib/exact-patch.js');
const { filterCriteriaForSandbox } = require('./lib/draft-sandbox.js');
const { runOrientPass } = require('./orient-pass.js');
const { decideOrientReuse } = require('./orient-reuse.js'); // a retry reuses orient notes that still hold
const { runPlanCritique } = require('./plan-critique.js');
const { runSearches } = require('./project-search-fetch.js');
const { fetchForQueries: archImportFetch } = require('./arch-import-fetch.js');
const { resolveAccessibleRoots } = require('./accessible-roots.js');
const { recordCall: defaultRecordModelCall } = require('./model-stats-client.js');
const { appendHistoryEvent, setHistoryPersistHook } = require('./task-history.js');
const { checkTask: checkAlreadyExists } = require('./already-exists-check.js'); // a piece that only creates files already on the base is not drafted (dry-run by default)
const { detectSerialIntent } = require('./serial-intent.js');
const {
  beginDraftAttempt, recordPlan, recordImplement, recordCritique, recordOrient, recordPlanCritique, recordTier, finalizeDraftAttempt,
  isCappedText,
} = require('./draft-attempt-record.js');
const { appendTierWorkLog, pruneWorkLogs } = require('./work-log.js');
const { providerFor, labelFor, resolveModelProfile } = require('./model-provider.js');
const { isForgePause } = require('./gpu-guard.js');
const { getConfig, ensureRegistered } = require('./config.js');
const { missingFileCheck } = require('./draft-file-guard.js');
const { planImportBindingProblem, extractDeclaredTargets } = require('./adhoc-diff-sanity.js');
const { planTargetGuard } = require('./plan-target-guard.js');
const { missingBacktickPaths } = require('./lib/path-validator.js');
const { resolvePlanPaths, formatPlanPathLines } = require('./plan-path-resolver.js');
const { withLock: defaultWithLock } = require('./single-flight-lock.js');
const gpuArbiter = require('./gpu-arbiter.js');
const { parseClarificationOptions } = require('./agentic-draft-common.js');
const { resolveGroundingRef, readFileAtRef, resolveAtRef, repairTargetGone } = require('./stacked-grounding.js');
const { checkDraft, checkCitationsAgainstHarnessFiles } = require('./fact-checker.js');
const { draftAdhocViaLocalAgenticWrite } = require('./local-agentic-write-draft.js');
const { runPendingDeveloperTurn } = require('./developer-case-lane-end.js');
const { checkConflict } = require('./conflict-check.js');
const { draftResearchImplement } = require('./research-agentic-draft.js');
const { resolveSourceName, getRegisteredSource } = require('./task-source-registry.js');
const { getScriptHandler } = require('./script-handler-registry.js');
const { getPreDispatchGate } = require('./deterministic-recheck-registry.js');
const { buildGateFalsePositiveDraft } = require('./lib/gate-verdict.js');
const { selectAbModel } = require('./ab-model-select.js');
const { resolveStrategy } = require('./model-strategies.js');
const { parseJsonMaybeFenced } = require('./json-fence.js');
const { writeHeartbeatFile } = require('./heartbeat.js');
const { PINNED_NUM_CTX } = require('./gpu-capacity.js');
const { fromLocalModelFailure, retryDecision } = require('./pipeline-errors.js');
const { postJson } = require('./ollama-http.js');
const { checkOllamaReachable } = require('./ollama-health.js');
const { logPipelineEvent } = require('./pipeline-history.js');
const { recordAttempt: recordLedgerAttempt } = require('./capability-ledger.js');
const { recordAvoidedLane } = require('./premium-rotation.js');
const { PER_CALL_TIMEOUT_CEILING_MS } = require('./local-client.js');
const { getModelProfile } = require('./model-profile-registry.js');
const { localOllamaLockKey, writeTaskJson, researchClaudeStatus, isResearchDomainTask, draftDoneDetail, concludeDraft } = require('./lib/draft-lifecycle.js');
const { candidateSplitToHubEnabled } = require('./lib/candidate-split-route.js');
const { isCandidateFulfillmentSource, refreshCandidateFetchedFiles, isEmptyApprovalSource, isAdvisoryProseSource, parseHarnessQueries, runHarnessSearch, extractCandidateSnippet, distinctiveLine, findEditFarFromAnchor } = require('./lib/harness-search.js');
const { isOnline } = require('./connectivity-check.js');
const { checkCargoOnce } = require('./lib/cargo-check.js');
const { usesGroupB } = require('./lib/apply-core.js');
const { canonicalizeEdits } = require('./lib/find-canonicalize.js');
const { resolveDraftContext, runStalenessFastpath, draftAdhocBranch, draftResearchBranch, runUiVisibilityFastpath } = require('./lib/draft-context.js');
const { computePlanNumPredict, tryDeterministicScriptExtractEdit, tryDeterministicOnePassDecompose, tryDeterministicNodeModuleDecompose, tryDeterministicBlueprintDecompose, tryDeterministicLiteralEdit } = require('./lib/deterministic-extract.js');
const { runCritiqueAndRevision, computeImplementBudget, callImplementModel } = require('./lib/implement-critique.js');

// 2026-11-04, this task: conflict check runs before implement to catch file overlap with
// other open branches EARLY (the dashboard's _check_conflicts only runs during review, too
// late). If a conflict is detected, the draft is blocked with a needs-human-decision verdict
// so a human can decide which branch to keep. This prevents the class of 13 branches that all
// failed with "it conflicts with # other open branch(#)" because the check ran after work was
// already done.
// Plan-path stage (step 1 of 2): resolves every path the plan cites against the tracked
// files, via the pure plan-path-resolver.js. One read-only `git ls-files` per plan; a git
// failure is recorded on task.planPathResolutions and the stage continues with an empty
// tracked list. Only an ambiguous resolution (two or more basename candidates) blocks.
// Returns { blocked: true, reason } or null. The old planTargetGuard still runs after this.
// Short-name resolution: a basename with several tracked matches is resolved, not blocked,
// when exactly one of those matches is named in full as an edit target elsewhere in the plan
// (and not in a negated line) or is in the task's own file list. A match the plan names only
// in a negated line ("do not edit", "leave alone", "untouched", ...) never counts as named,
// so the file list decides then. Returns the full path, or null (block as today).
const NEGATION_RE = /do not edit|don't edit|do not touch|leave alone|stays as it is|needs no change|follow the pattern in|not touched|untouched/i;

function mentionsPath(line, p) {
  let from = 0;
  for (;;) {
    const i = line.indexOf(p, from);
    if (i < 0) return false;
    const before = i === 0 ? '' : line[i - 1];
    const after = line[i + p.length] || '';
    if (!/[\w./@-]/.test(before) && !/[\w@-]/.test(after)) return true;
    from = i + 1;
  }
}

function taskFileList(task) {
  const ctx = (task && task.promptContext) || {};
  const out = [];
  if (Array.isArray(ctx.files)) out.push(...ctx.files);
  else if (typeof ctx.files === 'string') out.push(...ctx.files.split(','));
  const m = String(ctx.rawText || '').match(/^\s*Files:\s*(.+)$/im);
  if (m) out.push(...m[1].split(','));
  return out.map((s) => String(s).replace(/[`*]/g, '').trim()).filter(Boolean);
}

function resolveShortNameFromPlan(candidates, planText, task, editSet) {
  const fullCands = candidates.filter((c) => c.includes('/'));
  const positives = new Set();
  const untouched = new Set();
  for (const line of String(planText || '').split('\n')) {
    const negated = NEGATION_RE.test(line);
    for (const c of fullCands) {
      if (!mentionsPath(line, c)) continue;
      if (negated) untouched.add(c);
      else if (editSet && editSet.has(c)) positives.add(c);
    }
  }
  const listed = new Set(taskFileList(task));
  const inList = candidates.filter((c) => listed.has(c));
  if (positives.size > 1) return null;
  if (untouched.size > 0) {
    if (inList.length !== 1) return null;
    const pick = inList[0];
    return untouched.has(pick) && !positives.has(pick) ? null : pick;
  }
  if (positives.size === 1) {
    const only = [...positives][0];
    return inList.length === 0 || (inList.length === 1 && inList[0] === only) ? only : null;
  }
  return inList.length === 1 ? inList[0] : null;
}

function runPlanPathStage(task, planText, repoRoot) {
  const { execFileSync } = require('child_process');
  if (!Array.isArray(task.planPathResolutions)) task.planPathResolutions = [];
  let tracked = [];
  try {
    tracked = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 })
      .split('\n').map((l) => l.trim()).filter(Boolean);
  } catch (e) {
    task.planPathResolutions.push({ kind: 'error', stage: 'git-ls-files', message: String((e && e.message) || e) });
    tracked = [];
  }
  let all = [];
  let editOnly = [];
  try {
    all = Array.from(extractDeclaredTargets(task, planText, { includeCreated: true }) || []);
    editOnly = Array.from(extractDeclaredTargets(task, planText, { includeCreated: false }) || []);
  } catch { all = []; editOnly = []; }
  const editSet = new Set(editOnly);
  // Create-marker fallback: extractDeclaredTargets' createTargets() misses "Create `path`" (its regex is built in a template literal, which drops the backslash in \s and \b), so scan the plan directly for create verbs as well.
  for (const m of String(planText || '').matchAll(/\b(?:create|write|generate|author)\s+(?:(?:the|a|an|new|single|plain-text|deliverable|as|file|at|named)\s+)*`?([\w./@-]+\.\w+)`?/gi)) {
    if (!all.includes(m[1])) all.push(m[1]);
  }
  const createMarkers = all.filter((p) => !editSet.has(p));
  const resolutions = resolvePlanPaths({ citedPaths: all, createMarkers, trackedFiles: tracked }).map((r) => {
    if (r.action !== 'ambiguous') return r;
    const picked = resolveShortNameFromPlan(r.candidates, planText, task, editSet);
    return picked ? { path: r.path, action: 'corrected', from: r.path, to: picked } : r;
  });
  for (const r of resolutions) task.planPathResolutions.push(r);
  task.planPathLines = formatPlanPathLines(resolutions);
  const ambiguous = resolutions.filter((r) => r.action === 'ambiguous');
  if (!ambiguous.length) return null;
  const detail = ambiguous.map((r) => `${r.path} could be ${r.candidates.join(' or ')}`).join('; ');
  return { blocked: true, reason: `plan cites missing-file target(s) with more than one tracked match: ${detail}; name the exact path to resolve` };
}

async function preFlightConflictCheck(task, { pipelineDir, repoRoot }) {
  if (!pipelineDir || !repoRoot) return null;
  try {
    const proposedFiles = task.promptContext?.proposeFiles || task.promptContext?.files || [];
    if (!proposedFiles.length) return null;
    
    const openBranches = [];
    const pendingDir = path.join(pipelineDir, 'queue', 'pending');
    if (fs.existsSync(pendingDir)) {
      const files = fs.readdirSync(pendingDir).filter(f => f.endsWith('.json'));
      for (const file of files) {
        if (file === `${task.id}.json`) continue; // Skip self
        try {
          const otherTask = JSON.parse(fs.readFileSync(path.join(pendingDir, file), 'utf8'));
          if (otherTask.id?.startsWith('adhoc/triage-queue')) continue;
          const match = otherTask.id?.match(/^agent\/(.+)$/);
          if (match) {
            const branch = match[1];
            const r = await new Promise((resolve) => {
              const { execFileSync } = require('child_process');
              try {
                const out = execFileSync('git', ['diff', '--name-only', 'origin/main', `origin/${branch}`], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 30_000 });
                resolve({ files: out.split('\n').map(l => l.trim()).filter(Boolean) });
              } catch (e) {
                resolve({ files: [] });
              }
            });
            openBranches.push({ branch, files: r.files });
          }
        } catch (e) {
          // Skip unreadable
        }
      }
    }
    
    const conflicts = [];
    for (const open of openBranches) {
      const overlap = proposedFiles.filter(pf => open.files.includes(pf));
      if (overlap.length) {
        conflicts.push({ branch: open.branch, files: overlap });
      }
    }
    
    if (conflicts.length) {
      return {
        verdict: 'needs-human-decision',
        reason: `it conflicts with ${conflicts.length} other open branch(es) that touch the same files (${conflicts.map(c => c.branch).join(', ')}); keep one`,
        conflicts,
      };
    }
  } catch (e) {
    // Best-effort: a conflict check failure must never break the draft
    console.error(`Conflict check failed: ${e.message}`);
  }
  return null;
}

// 2026-09-08, Grimmethy: "fix worker-1" -- see gpu-arbiter.js's own header for the
// incident (worker-1's qwen2.5:3b starved into repeated hard OLLAMA_TIMEOUTs by
// worker-reasoning's qwen3.8:27b-q4_K_M generating concurrently on the same physical
// GPU). Same OLLAMA_URL default local-client.js/local-tool-client.js already use for the
// real call itself -- this process's own env IS the real endpoint it's about to hit, so
// reading it here (rather than threading a new param through) is exact by construction.
// 2026-09-08, Second Brain [[dspy-refine]] research: dspy.Refine deliberately samples
// EVERY retry at temperature=1.0 (a distinct rollout_id per attempt) specifically to
// avoid attempts collapsing into near-identical repeats -- confirmed against the real
// dspy source, not assumed. Every retry-capable call site below (the plan re-roll,
// implement-retry) used the exact same fixed 0.4 as the first attempt, with no diversity
// mechanism at all -- a second real incident (arch-import-review-ac-4, three retries at
// the same temperature reproducing the same truncated-JSON split three times running)
// makes the cost of that concrete, not just theoretical. Scoped to retry-capable call
// sites ONLY (a call that has ALREADY failed once) -- never the first attempt, so a
// currently-succeeding first try never regresses; more sampling diversity on a call that
// already failed can only help, never hurt.
const RETRY_TEMPERATURE = 1.0;

// 2026-11-04: max retries for a truncated split-mode implement response before blocking the task.
// Configurable for tuning; default 3 matches the task's acceptance criterion.
const SPLIT_TRUNCATION_MAX_RETRIES = 3;

// Populate the registry with this repo's built-ins AND any AGENT_MANAGER_REGISTER_PATH
// plugin sources (agent-manager-hygiene). local-draft.js's draft path calls
// buildPlanPrompt/buildImplementPrompt (prompts.js), which look the builder up by source
// name on the registry -- without this, a plugin-source task (arch_review,
// observability_fix, ...) hits genericFallbackPlanPrompt and dies with "no prompt template
// for domain=default source=arch_review". Matches apply-task.js / get-grounding-source.js.
// (Before the 2026-08-27 plugin split, requiring prompts.js -> task-sources.js registered
// everything eagerly; it no longer covers plugin sources.)
ensureRegistered();

// research_task drafting is the one path with no local equivalent -- WebSearch/WebFetch
// exist only in the Claude Code CLI (2026-09-01: everything else in the reasoning path
// now runs on the local model). So research runs ONLY when a deployment has explicitly
// opted it onto Claude (AGENT_MANAGER_CLAUDE_SOURCES) AND a token is set AND Claude isn't
// paused; otherwise the task blocks cleanly with a legible reason instead of wedging.
// Returns { ok: true } or { ok: false, reason }.
// 2026-09: routing into the research branch was keyed only on task.domain === 'research',
// so a task titled "Research: ..." that arrived through a different domain (e.g. an
// adhoc-sourced brain-dump spawn) fell straight into the adhoc tier ladder / plan-stage
// model call instead of draftResearchBranch. Same pre-model-call string-gate style as
// detectExternalDependency in local-agentic-write-draft.js: cheap, O(title), deterministic.
// A one-line summary for the 'draft-done' checkpoint, assembled from whatever the draft
// branch already stamped on the task (adhoc resolution, retry count, model). Returns
// undefined when there's nothing worth showing -- appendHistoryEvent then omits `detail`.
// The draft phase is complete and the task is heading to review. Emit an explicit
// 'draft-done' checkpoint -- bookend to the 'draft-started' event above, and the same
// -started/-done pairing plan/implement/critique/review already have -- BEFORE the
// terminal 'needs-review' entry, so the per-task Pipeline History shows the draft phase
// closing, not just the next state opening. (local-worker.ps1 records this seam as
// Invoke-TaskDb 'draft-done'; the bash port never substituted a history event for it.)
// Every draft-success return in draftTask/draftAdhocBranch/research/product_spec funnels
// through here. Idempotent w.r.t. task.status.
// task-sources.js's nextCandidateFulfillmentTask() -- the shared candidate-consumer every
// candidateFulfillment: true source uses, each fetching real file content (fetchedFiles)
// for the exact files their own candidate names, so their implement pass always has real
// content to ground a find/replace in. 2026-08-23: was a hardcoded array here (a near-
// duplicate of allowEmptyImplement just below, and of review-task.js's own now-removed
// EMPTY_APPROVAL_SOURCES) -- now reads the flag straight off each source's own
// registerTaskSource() entry instead, so a plugin's own registration is the only place
// that needs to say so. See function-length-review.js's registration for the pattern.
// promptContext.fetchedFiles is a snapshot taken ONCE at candidate-creation
// (nextCandidateFulfillmentTask, task-sources.js) and, until now, never refreshed before
// the DRAFT prompt was built -- only before review (get-grounding-source.js's
// refreshFetchedFileContent). Confirmed live 2026-09-02: 10 blocked observability_fix
// tasks kept re-drafting a duplicate `import logging` / a stale `except` target, because a
// SIBLING AC on the same file (app.py, hardware_stats.py, ...) had merged its own import
// addition in the meantime and the frozen snapshot still showed the pre-merge file. Re-read
// each fetched path from disk here, re-windowed the same way, so plan + implement +
// findUnverifiedEdit all see current reality. Best-effort: a deleted/moved/unreadable path
// keeps its frozen copy (stale grounding beats none), same fallback as the review path.
// Same shape as isEmptyApprovalSource/isCandidateFulfillmentSource above -- reads the
// advisoryProse flag straight off each source's own registerTaskSource() entry (same
// flag review-task.js's own isAdvisoryProseSource() already reads, not exported from
// there so re-declared here rather than reached into a sibling module's internals).
// Between plan and implement, several task sources need the QUERY: lines their plan pass
// proposed actually run against a real search harness, with the hits handed to the
// implement pass as grounding (rather than leaving the local model to invent file paths or
// projects -- see this file's header). `harnessSearch` on the source's registration says
// which harness: 'archImport' greps agent-manager's own repo (archImportFetch ->
// promptContext.harnessHits/harnessFiles); 'projectSearch' hits the GitHub/HF search APIs
// (-> promptContext.searchResults). ADR-0022 Stage A4 -- one generic step here replaces six
// near-identical `if (task.source === ...)` branches.
// 2026-08-23, Grimmethy: "build it" -- caught live: even with real fetchedFiles content
// given (task-sources.js's own 2026-08-21 grounding fix), the model still routinely wrote
// a plausible-but-fabricated `find` string that matched nothing in the real file --
// confirmed on observability-fix-ac-27, where the fetched 8000-char excerpt of a large
// file simply didn't happen to contain the section the candidate actually concerned, and
// the model guessed instead of reporting that gap. This previously surfaced only at
// APPLY time (apply-group-b.js's own "find string not found" error), well after a full,
// real review cycle had already been spent on a draft that was never going to apply.
// Verifies the SAME thing apply-group-b.js will eventually check, just immediately after
// implement instead of after a wasted review -- returns the first mismatch found, or
// null if every edit-mode item's find string genuinely appears in its named file's
// fetched content (a `create` item, or a file fetchedFiles doesn't have -- fetch failed,
// or it's a legitimate new file -- is not checked here; only a verifiable claim is).
// A candidate-fulfillment task's promptContext.body carries the flagged code as a
// `Snippet:` fenced block (observability_* / performance_* / function_length_* candidates).
// Pull it out so the implement-verify step can check the model edited THAT block.
// An import/logger line an `_fix` edit routinely re-adds even when the file already has it
// (observed live: 5 blocked observability_fix tasks -- "duplicate import logging").
const REDUNDANT_LINE_RE = /^\s*(?:import logging|from logging import|(?:logger|log|_log|LOG|LOGGER)\s*=\s*logging\.getLogger\([^)]*\))\s*$/;

// The most distinctive single line of a snippet (longest non-trivial, non-comment line) --
// used to locate the flagged block inside the real file even when leading/trailing lines
// of the snippet were paraphrased or reindented.
// 2026-09-02: a candidate-fulfillment edit whose `find` string is a real substring of the
// file but sits far from the block the candidate actually flagged (observed live: 8 blocked
// observability_fix tasks -- the model targeted `except OSError:` when the flag was
// `except Exception:`, an `except` that returns a 504, a catch that already had logging).
// A `function NAME(` / `const NAME = (…) =>` / `const NAME = function` / `NAME = async` --
// the declaration forms a candidate-fulfillment diff introduces a new helper as.
const HELPER_DECL_RE = /(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|(?:^|\n)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g;

function helpersDeclaredIn(text) {
  const names = new Set();
  let m;
  HELPER_DECL_RE.lastIndex = 0;
  while ((m = HELPER_DECL_RE.exec(String(text || '')))) names.add(m[1] || m[2]);
  return [...names];
}

// AC-20 (pipeline_forensics_fix): a compliant implement output is EITHER real JSON (a
// Group B diff or a candidate split array -- parseJsonMaybeFenced succeeds) OR the
// literal FALSE POSITIVE escape line groupBJsonInstructions instructs the model to use
// when there's nothing to change. Anything else -- prose, hedging, a description of the
// code instead of a diff -- is neither, and would otherwise flow straight into critique
// and a full review-vote cycle before finally being rejected there for the exact same
// reason. Checked right before the implement->critique hand-off, in both implement
// paths (finalizeCandidateFulfillment and runImplementPass's own tail) -- harmless for a
// normal Group-B diff response, which is already valid JSON and passes immediately.
function isImplementOutputCompliant(task, implementResponse) {
  // Scoped to sources that actually use groupBJsonInstructions (prompts.js) -- the
  // instruction block this FALSE POSITIVE escape line lives in, and the only shape this
  // gate knows how to validate. A source with its own custom apply() (usesGroupB false --
  // advisoryProse candidate write-ups, product_spec's outline/markdown, etc.) was never
  // asked to produce JSON or a FALSE POSITIVE line in the first place; its own compliant
  // output is prose by design, so there is nothing for this gate to check. Confirmed live:
  // without this scoping, an advisoryProse source's normal "### AC-NNN" candidate
  // write-up and a product_spec_outline's markdown both got misread as non-compliant,
  // triggering a spurious extra implement call.
  if (!usesGroupB(task)) return true;
  const trimmed = (implementResponse || '').trim();
  if (trimmed.includes('FALSE POSITIVE')) return true;
  try {
    const parsed = parseJsonMaybeFenced(trimmed);
    return parsed !== null && parsed !== undefined;
  } catch {
    return false;
  }
}

// implementResponse + the candidate's fetched files (+ optionally the flagged code snippet,
// the candidate's declared Files: list) -> the first problem found, or null. Verifies the
// SAME things apply-group-b.js will eventually check PLUS the two integration failures the
// local model repeatedly ships (helper added but never called; a multi-file candidate's
// second file left untouched), immediately after implement instead of after a wasted
// review cycle.
// `problem`: 'find-missing' (default), 'wrong-block', 'duplicate-import',
//            'helper-not-wired', 'files-incomplete'.
function findUnverifiedEdit(implementResponse, fetchedFiles, { anchorSnippet = '', declaredFiles = [] } = {}) {
  const trimmed = (implementResponse || '').trim();
  if (!trimmed || trimmed === '""' || trimmed === "''") return null; // effectively empty -- nothing to verify
  let parsed;
  try {
    parsed = parseJsonMaybeFenced(trimmed);
  } catch {
    return null; // malformed JSON is a separate, pre-existing failure mode -- not this check's job
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const byPath = new Map((fetchedFiles || []).map((f) => [f.path, f.content]));
  const snippet = typeof anchorSnippet === 'string' ? anchorSnippet.trim() : '';

  // (a) A multi-file candidate whose declared Files: list is not fully covered by the diff
  //     -- the local model routinely edits file 1 and silently drops file 2
  //     (pipeline-forensics-fix-ac-1, -ac-14).
  const editable = new Set(
    items.filter((it) => it && (it.mode === 'edit' || it.mode === 'create' || it.mode === 'delete')).map((it) => it.file),
  );
  const declared = (declaredFiles || []).filter(Boolean);
  if (declared.length >= 2) {
    const missing = declared.filter((f) => !editable.has(f));
    if (missing.length > 0 && missing.length < declared.length) {
      return { problem: 'files-incomplete', missing, declared };
    }
  }

  // (b) A helper defined by the diff that nothing in the diff calls and the file does not
  //     already call -- "added finalizeResolution but never invoked it"
  //     (pipeline-forensics-fix-ac-6, -ac-8, -ac-4).
  const allAdded = items.map((it) => String(it && (it.replace ?? it.content) || '')).join('\n');
  const allFinds = items.map((it) => String(it && it.find || '')).join('\n');
  for (const item of items) {
    if (!item || (item.mode !== 'edit' && item.mode !== 'create')) continue;
    const added = String(item.replace ?? item.content ?? '');
    const findText = String(item.find ?? '');
    const fileContent = byPath.get(item.file) || '';
    for (const helper of helpersDeclaredIn(added)) {
      if (findText.includes(helper)) continue;                 // rewriting an existing decl, not adding
      if (new RegExp(`\\b${helper}\\s*\\(`).test(fileContent)) continue; // file already calls it
      const callRe = new RegExp(`\\b${helper}\\s*[(\`]|=\\s*${helper}\\b|\\b${helper}\\s*;`);
      const otherRefs = (allAdded.match(new RegExp(`\\b${helper}\\b`, 'g')) || []).length;
      const wiredElsewhere = allFinds.includes(helper) || callRe.test(allAdded.replace(added, ''));
      if (otherRefs <= 1 && !wiredElsewhere) {
        return { problem: 'helper-not-wired', helper, file: item.file };
      }
    }
  }

  for (const item of items) {
    if (!item || (item.mode !== 'edit' && item.mode !== 'create')) continue;
    const content = byPath.get(item.file);

    // Re-adding an import/logger line the file already has.
    const added = String(item.replace ?? item.content ?? '');
    const findText = String(item.find ?? '');
    if (content != null && added) {
      for (const line of added.split('\n')) {
        if (!REDUNDANT_LINE_RE.test(line)) continue;
        const t = line.trim();
        if (findText.includes(t)) continue; // the model is rewriting that exact line, not adding a second
        if (content.split('\n').some((cl) => cl.trim() === t)) {
          return { file: item.file, problem: 'duplicate-import', duplicateLine: t };
        }
      }
    }

    if (item.mode !== 'edit' || !findText) continue;
    if (content == null) continue; // no fetched content to verify against -- not this check's job
    if (!content.includes(findText)) {
      return { file: item.file, find: findText, problem: 'find-missing' };
    }
    if (snippet && findEditFarFromAnchor(findText, content, snippet)) {
      return { file: item.file, find: findText, problem: 'wrong-block', anchorSnippet: snippet };
    }
  }
  return null;
}

// 2026-08-26, root-caused live via arch-review-ac-4 (see prompts.js's
// candidateSplitInstructions for the full incident/design) -- detects a `{"mode":
// "split"}` implement response for a candidate-fulfillment source before it ever reaches
// critique (there's no diff to critique, same reasoning adhoc-agentic-draft.js's own
// RESOLUTION: decompose already established). Returns null for anything that isn't a
// split attempt at all (the normal edit/create/delete/empty paths continue exactly as
// before); { invalid: true, reason } if the model said "split" but didn't follow through
// with well-formed sub-candidates (a real, distinguishable failure -- blocked outright,
// same "fail loud, don't silently downgrade" treatment RESOLUTION: decompose's own
// invalid-JSON case gets); { candidates } on a genuine, well-formed split.
//
// 2026-09-08, Second Brain [[dspy-signatures]] research applied: DSPy validates a call's
// output SHAPE deterministically before ever considering the call complete, rather than
// scanning free text after the fact and hoping a heuristic classifies it correctly --
// root-caused live (arch-import-review-ac-4) that this function's own "malformed JSON is
// a separate failure mode, not this check's job" carve-out was silently absorbing a REAL
// split attempt: the model's response genuinely began `{"mode":"split","candidates":[...`
// but got cut off mid-JSON (numPredict exhausted mid-response), so JSON.parse threw and
// this returned null -- indistinguishable from "never attempted a split at all". The
// truncated response then fell through as ordinary prose, got scanned by fact-checker's
// ALL-CAPS-field heuristic (unrelated to this check), and blocked on hallucinated-looking
// constant names three retries running before exhausting -- the REAL failure (ran out of
// output budget mid-split) was never surfaced at all. SPLIT_MODE_MARKER_RE recognizes
// "this was clearly attempting mode:split" even when the JSON is broken, so a truncated
// split attempt gets its own loud, distinguishable, actionable failure (the existing
// `invalid: true` path below) instead of silently masquerading as plain prose.
const SPLIT_MODE_MARKER_RE = /"mode"\s*:\s*"split"/;

// 2026-11-04: recover complete sub-candidates from a truncated split response (arch-review-ac-70, arch-review-ac-395).
// When the model's output is cut off mid-JSON, scan for complete `{...}` blocks in the candidates array and return them
// as `{ truncated: true, candidates: [...], reason: '...' }`. The caller uses recovered candidates directly (no retry)
// and drops the incomplete trailing one. Returns `{ invalid: true, reason: '...' }` only when no complete sub-candidate
// can be recovered -- that triggers a retry with reduced split size.
function extractCompleteSubCandidatesFromTruncated(trimmed) {
  const candidatesMatch = trimmed.match(/"candidates"\s*:\s*\[/);
  if (!candidatesMatch) return null;
  const arrStart = candidatesMatch.index + candidatesMatch[0].length;
  let depth = 0;
  let inString = false;
  let stringEscape = false;
  let candidateStart = -1;
  const complete = [];
  for (let i = arrStart; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (stringEscape) { stringEscape = false; continue; }
    if (ch === '\\' && inString) { stringEscape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') {
      if (depth === 0) candidateStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && candidateStart !== -1) {
        const candidateText = trimmed.slice(candidateStart, i + 1);
        try {
          const parsed = JSON.parse(candidateText);
          if (parsed && typeof parsed === 'object' && typeof parsed.title === 'string' && parsed.title.trim()
            && typeof parsed.problem === 'string' && parsed.problem.trim()
            && typeof parsed.solution === 'string' && parsed.solution.trim()) {
            complete.push(parsed);
          }
        } catch {
          // Not valid JSON, skip
        }
        candidateStart = -1;
      }
    }
  }
  return complete.length > 0 ? complete : null;
}

function parseCandidateSplit(implementResponse) {
  const trimmed = (implementResponse || '').trim();
  if (!trimmed || trimmed === '""' || trimmed === "''") return null;
  const looksLikeSplitAttempt = SPLIT_MODE_MARKER_RE.test(trimmed);
  let parsed;
  try {
    parsed = parseJsonMaybeFenced(trimmed);
  } catch {
    if (looksLikeSplitAttempt) {
      // Try to recover complete sub-candidates from the truncated JSON
      const recovered = extractCompleteSubCandidatesFromTruncated(trimmed);
      if (recovered && recovered.length >= 1) {
        return { truncated: true, candidates: recovered, reason: `Implement pass response was truncated mid-JSON (mode "split" detected) but ${recovered.length} complete sub-candidate(s) were recovered before the cut point. Using recovered candidates and dropping incomplete trailing ones.` };
      }
      return { invalid: true, reason: 'Implement pass appears to have attempted mode "split" (the response contains "mode":"split") but the JSON is truncated or malformed and could not be parsed -- likely ran out of output budget mid-response. Retry with fewer/shorter sub-candidates, or increase the implement budget.' };
    }
    return null; // malformed JSON with no split marker is a separate, pre-existing failure mode -- not this check's job
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.mode !== 'split') return null;
  const raw = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  const isValidShape = (c) => c && typeof c.title === 'string' && c.title.trim()
    && typeof c.problem === 'string' && c.problem.trim()
    && typeof c.solution === 'string' && c.solution.trim();

  // dependsOn (2026-09-05, see prompts.js's candidateSplitInstructions for the incident:
  // two sibling sub-candidates, one structurally depending on the other, both offered for
  // drafting in the SAME tick because nothing tracked the relationship the model's own
  // prose already stated). The model writes dependsOn as a 0-based index into its OWN,
  // pre-filter candidates array -- remap it into the POST-filter `valid` array's own index
  // space here, since a candidate with a malformed shape can be dropped between the two,
  // and that's the index space applyCandidateSplit (apply-task.js) actually numbers
  // against. A malformed/self/forward/dangling reference just means "no dependency"
  // rather than corrupting the ordering of everything downstream.
  const rawToValidIndex = raw.map(() => -1);
  const valid = [];
  raw.forEach((c, i) => {
    if (!isValidShape(c)) return;
    rawToValidIndex[i] = valid.length;
    valid.push({ ...c, _rawIndex: i });
  });

  if (valid.length < 2) {
    return { invalid: true, tooFew: true, usable: valid.length, proposed: raw.length, reason: `Implement pass said mode "split" but only ${valid.length} of ${raw.length} proposed sub-candidate(s) had a real title/problem/solution -- at least 2 well-formed sub-candidates are required` };
  }

  valid.forEach((c, finalIndex) => {
    const depRaw = raw[c._rawIndex].dependsOn;
    let dep = null;
    if (Number.isInteger(depRaw) && depRaw >= 0 && depRaw < raw.length) {
      const depFinal = rawToValidIndex[depRaw];
      if (depFinal !== -1 && depFinal < finalIndex) dep = depFinal;
    }
    c.dependsOn = dep;
    delete c._rawIndex;
  });

  return { candidates: valid };
}

// Resolves the per-call backend, its think capability, and the lock wrapper for one
// draftTask() run -- all of it depends on the task object (reasoning tier, model profile,
// resolved label), none of it mutates the task. Returns the four things every real
// model-call site below shares.
// Deterministic staleness-recheck short-circuit (2026-08-23, Grimmethy: "How do we
// systematically solve this issue in the future. We need to harden the system so that we
// don't have to keep manually following up on these" -- see staleness-fastpath.js's own
// header for the incident this fixes: a staleness_audit task for a scanner-originated
// finding burned all 3 infra-requeue rounds on real local-model timeouts over ~2 hours
// and permanently blocked, needing a human to manually re-derive an answer a regex could
// give with certainty). When the ORIGINAL flagged task came from a scanner rule this
// pipeline can re-run directly (observability_review/performance_review -- see
// staleness-fastpath.js's RULE_DETECTORS), skip the plan+implement local-model calls
// ENTIRELY and report the real, current re-scan result instead -- same "the answer is
// already 100% determined, construct it directly" reasoning the deterministic
// find/replace short-circuit below already applies to a different case. Populates
// harnessHits the same shape the existing harness-grounded branch would have, so
// stalenessAuditImplementPrompt/review-task.js's own evidence-consistency checks see
// real, true evidence either way -- this still goes through the SAME critique-skip-
// then-review pipeline as every other staleness_audit report, preserving the "archive
// only takes effect after an independent review vote" safety property
// staleness-auto-archive.js depends on; only the two calls that were actually timing out
// are removed.
//
// Returns the draftTask result object when it fully handled the task (plan + implement +
// critique-skip all constructed directly, task left at needs-review); returns null when
// the original finding isn't from a deterministically re-runnable rule, so the caller
// falls through to the normal harness-grounded local-model path unchanged.
// adhoc-shaped tasks ("Process now" queues one of these -- see task-source-registry.js's
// resolveSourceName() for why this checks the SAME resolved name apply-task.js's own
// writeArtifact() dispatch uses, not a raw task.domain === 'adhoc' check: this project's
// own task-domains.json has both 'default' and 'adhoc' keys, and default_task_domain()
// prefers 'default', so a real "Process now" task here carries domain:'default' despite
// being adhoc-shaped in every other respect -- confirmed live 2026-08-17 testing this
// exact feature) implement via a real agentic Claude Code CLI call against an isolated git
// worktree instead of the blind JSON-diff implement pass -- see adhoc-agentic-draft.js's
// own header (Brain Dump #67: formalize brain-dump processing inside the app itself, with
// real file access/test-running instead of a human doing it by hand outside the app).
// Critique+revision is deliberately skipped for this branch: a blind text-completion
// "revision" of an already-real unified diff would almost certainly corrupt it (diffs are
// strict, line-based format; a freeform rewrite is not a safe way to edit one) -- every
// path here returns a final draftTask result directly instead.
// research_task (Brain Dump #1 follow-up, 2026-08-17): same reasoning as the adhoc branch
// -- a real agentic Claude call (WebSearch/WebFetch this time, not
// Read/Grep/Glob/Edit/Write/Bash against a code repo) already did its own investigation
// and produced the final write-up; the local model's own plan/critique/revision loop
// would add nothing (there's no repo state to reason about, and "revision" of a research
// write-up the model already finished is redundant with the normal review-task.js pass
// this still flows into afterward).
// Fix (2026-08-31, bra-1788142124203): a plan can clear detectDegenerate (non-empty, no
// repeat/gibberish loop) while still being useless -- e.g. a lone "1. Inspect the current
// code" bullet. That stub then reaches implement with no map, and for adhoc the
// write-agentic pass burns its whole turn budget re-discovering what the task text already said.
const MIN_PLAN_CHARS = 200;

function planIsThin(text) {
  if (typeof text !== 'string') return true;
  text = stripPrinciplesSection(text); // principle answers are not plan substance
  if (text.trim().length < MIN_PLAN_CHARS) return true;
  // Count numbered steps whether the model wrote a bare list ("1.", "2)") or hung the
  // number off a markdown heading ("## 1.", "### 2)") -- the latter is a real, structured
  // plan and was being false-flagged as thin (bra-1788142124203 follow-up).
  const numberedSteps = (text.match(/^\s*(?:#{1,6}\s*)?\d+[.)]/gm) || []).length;
  return numberedSteps < 2;
}

// The best plan a PRIOR attempt on this same task already produced: task.lastGoodPlan (kept whole, and overwritten by the plan the
// principles gate accepted), else the newest non-degenerate, non-thin draftAttempts[].plan.text. An attempt's text is recorded BEFORE that
// gate and cut at PLAN_TEXT_CAP, so it can be the rejected roll or have lost its tail; a cut plan is never reused, from either place.
// null when there is nothing worth reusing.
// A plan is refused when enforcePrinciples left a principles reason on the task (it sets task.needsClarification.reason). Reuses that existing field only.
const PRINCIPLES_REFUSAL_REASONS = ['missing Principles section', 'missing P-5 visibility answer', 'missing P-4 failure-state answer'];
function isRefusedPlanTask(task) {
  const nc = task && task.needsClarification;
  return !!(nc && PRINCIPLES_REFUSAL_REASONS.includes(nc.reason));
}

function bestPriorPlan(task) {
  const usable = (text) => typeof text === 'string' && !isCappedText(text) && !planIsThin(text);
  const seedText = (text) => (isRefusedPlanTask(task) ? stripPrinciplesSection(text) : text);
  if (task && usable(task.lastGoodPlan)) return seedText(task.lastGoodPlan);
  const attempts = Array.isArray(task && task.draftAttempts) ? task.draftAttempts : [];
  for (let i = attempts.length - 1; i >= 0; i--) {
    const plan = attempts[i] && attempts[i].plan;
    if (plan && !plan.degenerate && usable(plan.text)) return seedText(plan.text);
  }
  return null;
}

// 2026-09-06: root-caused live -- 19 brain_dump_sort-spawned adhoc tasks ("implement
// this research finding/design option") ALL blocked "Plan pass degenerate: truncated"
// with EXACTLY 3/3 internal call() retries and 0 visible chars every time, regardless
// of promptContext.rawText length (396 to 1,619 chars, no correlation) -- ruling out
// "input too large" as the cause. These are fundamentally more open-ended than a
// typical concrete-bug-fix adhoc task ("here's a finding, figure out how to approach
// it" vs. "fix this specific thing"), and think:true reasoning apparently indulges
// extensively on that open-endedness before ever emitting visible plan text, hitting
// the 1400-token ceiling identically on every attempt -- a genuinely different failure
// shape from a stochastic partial truncation. 2800 matches adhoc-harness-draft.js's
// own real precedent for a similarly demanding pass (its implement call), not an
// arbitrary guess. Keyed on promptContext.brainDumpEntryId (a real structured field,
// not a text-content heuristic) -- present on every brain_dump_sort-spawned adhoc
// task; a higher ceiling costs nothing for a task that doesn't need it, since
// numPredict only bounds the MAXIMUM, never forces more tokens to be spent.
//
// 2026-09-06: same failure shape, different trigger -- 2 real pipeline_debrief tasks
// blocked "Plan pass degenerate: truncated" (confirmed via model_calls: doneReason
// 'length', i.e. the 1400-token ceiling hit before any visible QUERY: text). Its plan
// prompt embeds the SAME kind of large evidence-bundle text (debrief-bundle.js /
// forensic-bundle.js, up to a 28000-char DEFAULT_BUDGET_CHARS blob) that pipeline_
// forensics' own implement-side fix (isWholeDocReport, computeImplementBudget below)
// was built for -- and think:true reasons extensively about that blob before ever
// emitting the plan's own short output, the exact same mechanism as the brain-dump-
// entry case above. Checked live: the one window that stayed under ~22KB of evidence
// text passed its plan call fine at 1400; the one at the 28000-char cap did not --
// correlates with evidence size, not source identity, so this checks
// promptContext.evidenceText's length directly rather than hardcoding source names (a
// future evidence-bundling source gets this for free without needing its own carve-out
// here). Extracted to its own pure function (mirrors computeImplementBudget) purely for
// direct unit-testability.
// 2026-09-11 (screaminggoatclubmt, from the biggest single blocked-task cluster found
// live -- 21 of ~99 blocked tasks, all "Plan pass degenerate: truncated"): the two checks
// above only ever fired for promptContext.brainDumpEntryId or a specifically-named
// evidenceText field, so change_review/observability_fix/performance_fix/arch_discovery
// -- none of which use either field -- never got the higher budget despite hitting the
// EXACT same failure shape (0 visible chars, doneReason 'length', at the 1400 ceiling):
// change_review's plan prompt embeds a full diff (up to change-review.js's own 22000-char
// CHANGE_REVIEW_CONTEXT_BUDGET_CHARS) and asks the model to "walk EVERY changed hunk"
// before writing anything -- the same "reason extensively before emitting visible text"
// mechanism as the evidence-bundle case, just via a different field name. Checked live
// against the 14 real blocked instances of this cluster: promptContext sizes ranged
// 7170-21381 chars; the smallest observed failure was 7170, so 6000 leaves real margin
// without needing to hardcode these source names (a future large-context source gets
// this for free, same discipline as the evidenceText check already established here).

// Plan-pass pre-computation policies (HUB0094 · 1/2, function-length-fix-ac-44),
// extracted from runPlanPass so each is a single named, independently unit-testable
// unit. All three are pure -- no side effects, no I/O -- and preserve the exact
// expressions and evaluation order they had inline in runPlanPass. Deliberately NOT
// added to module.exports: they are module-private, same as bestPriorPlan's internals.

// Research-only tool grant: WebSearch/WebFetch for the research_task plan pass so its
// fact-like claims are looked up, not guessed; null for every other source (which
// keeps its plain no-tool completion exactly as before).
function buildResearchPlanTools(task) {
  return task.domain === 'research' ? { allowedTools: 'WebSearch,WebFetch', maxTurns: 8 } : null;
}

// Allow-empty-plan policy: emptyApproval-generator sources (minus candidate-
// fulfillment sources, which have a specific candidate to implement) and
// advisory-prose sources (whose plan output is supplementary grounding, never a
// required artifact) may legitimately produce an empty plan.
function computeAllowEmptyPlan(task) {
  return (isEmptyApprovalSource(task.source) && !isCandidateFulfillmentSource(task.source))
    || isAdvisoryProseSource(resolveSourceName(task));
}

// Adhoc substance gate: gate the plan on real substance for adhoc tasks only, and --
// for adhoc only -- seed the pass with the best prior plan on this task (bestPriorPlan
// above) rather than cold-rolling every retry. Never blocks on its own: a thin plan
// with no prior plan to fall back on still proceeds (with a note), exactly as before.
function computeSubstanceGate(task) {
  const substanceGated = resolveSourceName(task) === 'adhoc';
  const seedPlan = substanceGated ? bestPriorPlan(task) : null;
  return { substanceGated, seedPlan };
}

// Content-length of a plan roll: -1 when the roll is missing or degenerate, so any real
// response beats a degenerate one in the "keep whichever roll carries more content"
// comparison below. (HUB0079 1/3: hoisted out of runPlanPass so attemptSeedReroll can
// use it at module scope -- behavior identical to the inline arrow it replaced.)
const planLen = (r) => (r && !r.degenerate ? ((r.response || '').trim().length) : -1);

// Extracted from runPlanPass (2026-09-xx, HUB0079 1/3): the thin-plan re-roll + seed
// fallback sequence. runPlanPass used to inline all of this -- the one-shot re-roll of a
// thin (but not degenerate) adhoc plan, the stillThin calculation, and the
// seed-vs-thin dispatch that decides whether the implement tiers get the seed (a real
// plan from a prior attempt) or this roll's (possibly thin) response. Same behavior as
// before; pulled out so the re-roll/seed policy is unit-testable with a synthetic
// planResult and a stub callPlan without exercising the full plan-pass pipeline, and so
// future re-roll-policy changes (e.g. allowing two re-rolls) live in one place.
//
// Contract: mutates task.planResponse (and task.lastGoodPlan unless the roll is still
// thin), records the plan via recordPlan, and appends the 'plan-done' history event --
// exactly what the inline code did. The degenerate path is owned inline by runPlanPass,
// which guards `if (planResult.degenerate)` and returns blocked BEFORE calling this, so a
// degenerate planResult never reaches here -- the `!planResult.degenerate` in the re-roll
// condition below stays as the unit-test contract that a degenerate input simply skips
// the re-roll.
// Plan-stage cap for silent-catch-block dismissals (see silent-catch-plan-cap.js). Only an
// observability_review finding that the review already dismissed counts as an expected
// dismissal; a bare silent-catch-block rule never does, so a genuine finding's plan is never
// truncated. Logs 'plan-done-capped' only when the text actually shrinks.
function derivePlanCapContext(task) {
  const ruleId = (task.promptContext && (task.promptContext.originalRule || task.promptContext.rule)) || '';
  const expectedDisposition = (task.source === 'observability_review' && task.reviewDisposition === 'dismissed') ? 'dismiss' : null;
  return { ruleId, expectedDisposition };
}

// ruleId / expectedDisposition may be passed in (runPlanPass derives them once); when omitted they are derived from the task.
function capPlanForTask(task, text, appendHistoryEvent, ruleIdArg, expectedArg) {
  const derived = derivePlanCapContext(task);
  const ruleId = ruleIdArg !== undefined ? ruleIdArg : derived.ruleId;
  const expected = expectedArg !== undefined ? expectedArg : derived.expectedDisposition;
  const capped = require('./silent-catch-plan-cap').capPlanStageOutput(text, ruleId, expected);
  if (capped.length < text.length) {
    appendHistoryEvent(task, 'plan-done-capped', `ruleId=${ruleId} expectedDisposition=${expected} originalLength=${text.length} cappedLength=${capped.length}`);
  }
  return capped;
}

async function attemptSeedReroll({
  planResult, substanceGated, seedPlan, callPlan, recordModelCall, recordPlan, appendHistoryEvent, attempt, grounding, task, ruleId, expectedDisposition,
}) {
  let totalAttempts = planResult.attempts || 1;
  let reRolled = false;
  if (substanceGated && !planResult.degenerate && planIsThin(planResult.response)) {
    // One thin (but not degenerate) roll -- give it exactly one more, then keep whichever
    // of the two rolls carries more content.
    reRolled = true;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const reRoll = await callPlan(RETRY_TEMPERATURE, NOT_A_PLAN_NOTE);
    if (recordModelCall) {
      recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: reRoll, source: task.source, stage: 'plan' });
    }
    totalAttempts += reRoll.attempts || 1;
    if (planLen(reRoll) > planLen(planResult)) planResult = reRoll;
  }

  const stillThin = substanceGated && planIsThin(planResult.response);

  if (stillThin && seedPlan) {
    // Thin rolls, but a real plan from a prior attempt exists -- reuse it verbatim rather
    // than hand the implement tiers a stub with no map.
    task.planResponse = capPlanForTask(task, seedPlan, appendHistoryEvent, ruleId, expectedDisposition);
    task.lastGoodPlan = seedPlan;
    recordPlan(attempt, { text: seedPlan, attempts: totalAttempts, reRolled, seededFromPrior: true });
    appendHistoryEvent(task, 'plan-done', `${totalAttempts} attempt(s), reused a prior attempt's plan (${seedPlan.length} chars) after ${reRolled ? 'two thin rolls' : 'a thin roll'}`);
    return { planResult, totalAttempts, reRolled, stillThin, seededFromPrior: true };
  }

  task.planResponse = capPlanForTask(task, planResult.response, appendHistoryEvent, ruleId, expectedDisposition);
  // Fix 2b: keep the last good plan outside draftAttempts (so record collapse can't drop
  // it -- it is the seed source for any later retry). Never store a thin one.
  if (!stillThin) task.lastGoodPlan = planResult.response;
  recordPlan(attempt, {
    text: planResult.response,
    attempts: totalAttempts,
    ...(reRolled ? { reRolled: true } : {}),
    ...(seedPlan ? { seededFromPrior: true } : {}),
    ...(stillThin ? { thin: true } : {}),
    ...(grounding ? { grounded: true, groundingChars: grounding.text.length, anchorPaths: grounding.anchorPaths } : {}),
  });
  const notes = [
    seedPlan ? 'seeded from a prior plan' : null,
    reRolled ? 're-rolled once' : null,
    stillThin ? 'still thin, no prior plan to fall back on' : null,
  ].filter(Boolean);
  appendHistoryEvent(task, 'plan-done', `${totalAttempts} attempt(s), ${task.planResponse.length} chars${notes.length ? `, ${notes.join(', ')}` : ''}`);

  return { planResult, totalAttempts, reRolled, stillThin, seededFromPrior: false };
}

// Extracted from runPlanPass (HUB0079 2/3): the harness-search grounding step -- running the
// plan pass's proposed QUERY: lines against the real search harness the task's source declares
// (via `harnessSearch` on its registration in task-source-registry.js) and handing the hits to
// the implement pass. Which harness (if any) applies is a per-source dispatch concern, so this
// now owns it: resolve the source name, look up that source's harnessSearch kind, and only then
// invoke the shared harness runner (lib/harness-search.js) with the caller's fetchers. Same
// behavior as the inline block this replaced: a no-op (returns null) for every source without a
// `harnessSearch` registration, and -- when one is registered -- the runner's result is returned
// so runPlanPass can honor its networkUnavailable short-circuit. Pulled out so "which sources
// trigger a harness search" is unit-testable in isolation without driving the whole plan pass.
async function runHarnessSearchStep(task, projectSearchFetch, archImportFetch) {
  const sourceName = resolveSourceName(task);
  const harnessKind = getRegisteredSource(sourceName)?.harnessSearch;
  if (!harnessKind) return null;
  // Cross-repo (2026-09-04): every 'archImport'-kind source is fundamentally "what does
  // this pipeline's own code do" -- collapses to [repoRoot] with zero plugins loaded, so
  // this is additive only (see accessible-roots.js's own header for the incident this
  // closes). 'projectSearch' ignores `roots` entirely (external API, not a repo grep).
  const roots = resolveAccessibleRoots();
  return await runHarnessSearch(harnessKind, task, { projectSearchFetch, archImportFetch, roots, ...(harnessKind === 'projectSearch' ? { isOnlineFn: isOnline } : {}) });
}

// The plan pass plus its harness-search grounding step. Mutates task.planResponse (and,
// for a harnessSearch source, task.promptContext.harnessHits/searchResults) and emits the
// plan-done / harness-search history events. Returns { blocked: true, blockedReason } --
// after emitting the 'blocked' event -- when the plan pass produced no usable plan (and no
// prior plan to fall back on), else { blocked: false }.
// Extracted from runPlanPass (HUB0094 · 2/2, function-length-fix-ac-44): the model-
// invocation unit -- the callPlan closure runPlanPass used to assemble inline, plus the
// planLen length helper the re-roll "keep whichever roll carries more content" comparison
// uses. planLen is the module-level const hoisted out earlier (HUB0079 1/3, see its header
// above) -- it is defined in this module's scope, so returning it here is a plain in-scope
// reference, not a call to an undefined name. Same behavior as the inline closure it
// replaced: identical payload, same maybeLocked('plan') wrapping, planLen semantics
// unchanged. Pulled out so "how the plan is called" is one named unit.
function buildCallPlan(task, {
  maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, planPrompt, planNumPredict, researchPlanTools, allowEmptyPlan,
  attempt = null, sendBack = false,
}) {
  // note: why the previous reply is being asked for again; the plain first call passes none.
  const callPlan = async (temperature = 0.4, note = '') => {
    const prompt = note ? `${planPrompt}\n\n${note}` : planPrompt;
    const kind = sendBack ? 'principles-send-back' : note ? 'thin-re-roll' : temperature === RETRY_TEMPERATURE ? 'binding-re-plan' : 'first';
    const startedMs = Date.now();
    const keep = (outcome) => keepPlanCall(task, attempt, {
      kind, prompt, temperature, startedMs, local: resolvedCallIsLocal, numPredict: planNumPredict, think: profileSupportsThink, allowEmpty: allowEmptyPlan, tools: !!researchPlanTools, ...outcome,
    });
    let result;
    try {
      result = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt, think: profileSupportsThink, temperature, numPredict: planNumPredict, allowEmpty: allowEmptyPlan, source: task.source, taskId: task.id, stage: 'plan', isDraft: true, ...researchPlanTools }), 'plan');
    } catch (error) {
      if (!isForgePause(error)) keep({ error });
      throw error;
    }
    keep({ result });
    return result;
  };
  return { callPlan, planLen };
}

// Keeps one plan call's prompt and reply (src/plan-call-record.js). A call that could not be kept is noted in the task history too; the plan goes on.
function keepPlanCall(task, attempt, info) {
  if (!attempt) return;
  try {
    const entry = recordPlanCall(attempt, { ...info, pipelineDir: getConfig().pipelineDir, taskId: task.id, source: task.source, model: labelFor(task) });
    if (!entry.stored || !entry.promptStored) {
      appendHistoryEvent(task, 'advisory', `plan call ${entry.n} not stored: ${entry.why || entry.promptWhy}`);
    }
  } catch (err) {
    appendHistoryEvent(task, 'advisory', `plan call not stored: ${String((err && err.message) || err).slice(0, 200)}`);
  }
}

// Extracted from runPlanPass (HUB0094 · 2/2): the initial plan roll + its recordModelCall
// bookkeeping, which runPlanPass used to inline right before the degenerate guard. Same
// optional-call convention as before (recordModelCall may be omitted by a test double),
// same argument object. planLen is accepted as the comparison helper the re-roll policy
// consumes (owned by attemptSeedReroll, HUB0079 1/3) -- it is NOT referenced by this
// function and is threaded through purely so the caller can pass it onward.
async function executePlanRolls(callPlan, planLen, { substanceGated, recordModelCall, task }) {
  // Records the plan pass into model-stats.db, same as callImplementModel's own
  // recordModelCall below in this file -- previously the ONLY stage ever recorded there
  // at all, leaving the plan stage (and any re-roll -- a second, genuinely separate call)
  // entirely invisible to every cost/degenerate-rate/token-efficiency stat this pipeline
  // computes (2026-09-06, Grimmethy: "We need to fix cost tracking before we can even
  // begin to properly work on this problem"). recordModelCall may be omitted by a test
  // double, same optional-call convention callImplementModel's callers already rely on.
  let startedAt = new Date().toISOString();
  let startMs = Date.now();
  const planResult = await callPlan();
  if (recordModelCall) {
    recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: planResult, source: task.source, stage: 'plan' });
  }
  // The optional RETRY_TEMPERATURE re-roll + its own recordModelCall around the second
  // call are owned by attemptSeedReroll (HUB0079 1/3), which runPlanPass invokes right
  // after this via handlePlanResult -- the call order is unchanged.
  return { planResult, totalAttempts: planResult.attempts || 1, reRolled: false, planLen };
}

// Extracted from runPlanPass (HUB0094 · 2/2): the result-handling branches -- the
// degenerate guard (recordPlan -> appendHistoryEvent('blocked') -> return blocked) that
// used to sit inline after the initial roll, followed by the non-degenerate dispatch to
// attemptSeedReroll (HUB0079 1/3), which owns the task.planResponse/lastGoodPlan writes,
// its own recordPlan and appendHistoryEvent('plan-done') calls, and the bookkeeping
// locals. Call order, arguments, and side effects are exactly what the inline code did;
// returns { blocked: true, blockedReason, blockedStage: 'plan' } on a degenerate roll,
// else undefined after handing the (possibly re-rolled) plan to attemptSeedReroll.
async function handlePlanResult(task, attempt, { planResult, totalAttempts, reRolled, seedPlan, substanceGated, callPlan, recordModelCall, grounding, ruleId, expectedDisposition }) {
  if (planResult.degenerate) {
    const blockedReason = `Plan pass degenerate: ${planResult.degenerate}`;
    recordPlan(attempt, { degenerate: planResult.degenerate, attempts: planResult.attempts || 1 });
    appendHistoryEvent(task, 'blocked', blockedReason);
    // 2026-09-17: this used to set no blockedStage at all -- invisible to reject-retry-
    // check.js's entry gate (isReviewRejection/retryableDraftBlock/isPreCritiqueBlock/
    // isDraftFailureBlock all miss it), so a task landing here via 'blocked' with
    // status left at 'pending' (never even flipped to 'blocked') just sat in queue/
    // blocked/ forever with zero automated retry -- confirmed live: 2 of 4 stuck-child
    // hubs in Hub Tasks were gated on exactly this shape. 'plan' is deliberately not
    // 'review'/'apply'/'pre-critique'/'draft' so none of those checks accidentally match it.
    task.blockedStage = 'plan';
    // 2026-11 (HUB0822 1/3): clear any BLOCKER-TYPE tag the task may have picked up
    // from a prior implement pass. Without this, a task re-routed to plan carries its
    // old infra-error/design-question/budget-exhausted classification and the plan pass
    // output gets misclassified as infra-error on re-entry. The BLOCKER-TYPE line is
    // embedded in blockedReason as a line matching /BLOCKER-TYPE:\s*(design-question|budget-exhausted|infra-error|missing-prerequisite)\b/i;
    // strip that line (and the trailing newline) so the new degenerate-plan reason is
    // the only content.
    if (typeof task.blockedReason === 'string') {
      const BLOCKER_TYPE_RE = /BLOCKER-TYPE:\s*(design-question|budget-exhausted|infra-error|missing-prerequisite)\b/i;
      task.blockedReason = task.blockedReason
        .split('\n')
        .filter(line => !BLOCKER_TYPE_RE.test(line))
        .join('\n')
        .replace(/\n+$/, '');
    }
    return { blocked: true, blockedReason, blockedStage: 'plan' };
  }

  // Thin-plan re-roll + seed fallback (HUB0079 1/3): extracted from this function into
  // attemptSeedReroll above -- same behavior, now unit-testable in isolation. The call
  // mutates task.planResponse/lastGoodPlan, calls recordPlan (with the reRolled /
  // seededFromPrior / thin / grounding flags) and emits the 'plan-done' event; its return
  // value keeps the bookkeeping locals (totalAttempts, reRolled, stillThin,
  // seededFromPrior) available below.
  const seedReroll = await attemptSeedReroll({
    planResult, substanceGated, seedPlan, callPlan, recordModelCall, recordPlan, appendHistoryEvent, attempt, grounding, task, ruleId, expectedDisposition,
  });
  return { planResult: seedReroll.planResult, totalAttempts: seedReroll.totalAttempts, reRolled: seedReroll.reRolled, stillThin: seedReroll.stillThin, seededFromPrior: seedReroll.seededFromPrior };
}

// The acceptance-criteria step of runPlanPass, unchanged, as its own function so the plan-reuse path below applies exactly the same rules.
function applyPlanAcceptanceCriteria(task) {
  const repoRoot = getConfig().repoRoot;
  // A plan-derived criterion that needs a JS toolchain (tsc, build, tests) is dropped when the draft sandbox will have none (lib/draft-sandbox.js):
  // the draft cannot run it, and review rejects an unverified criterion (PF HUB0005-01). It reads the text before a made-up name is tagged.
  let sandboxFiltered = { dropped: [] };
  const ac = resolveAcceptanceCriteria(task, {
    repoRoot,
    filterPlanCriteria: (criteria) => (sandboxFiltered = filterCriteriaForSandbox({ criteria, source: 'plan-derived', repoRoot })).criteria,
  });
  if (sandboxFiltered.dropped.length) {
    appendHistoryEvent(task, 'advisory', `dropped ${sandboxFiltered.dropped.length} plan-derived acceptance criterion(s) that need a JS toolchain the draft sandbox does not have: ${sandboxFiltered.dropped.map((c) => c.slice(0, 90)).join(' | ')}`);
  }
  if (Array.isArray(ac.invented) && ac.invented.length) {
    appendHistoryEvent(task, 'advisory', `${ac.invented.length} plan-derived acceptance criterion(s) name an identifier that is not in the request, the plan steps or the repo (tagged as invented, none dropped): ${ac.invented.map((c) => c.slice(0, 90)).join(' | ')}`);
  }
  if (Array.isArray(ac.scopeDropped) && ac.scopeDropped.length) {
    appendHistoryEvent(task, 'advisory', `dropped ${ac.scopeDropped.length} plan-derived acceptance criterion(s) the task text rules out (${ac.scopeDropped.map((d) => d.rule + ': ' + d.criterion.slice(0, 90)).join(' | ')})`);
  }
  if (ac.inventedSkipped) {
    appendHistoryEvent(task, 'advisory', `invented-identifier check skipped (lookup failed: ${String(ac.inventedSkipped).slice(0, 120)}); plan-derived criteria kept as written`);
  }
  task.acceptanceCriteria = ac.criteria;
  task.acceptanceCriteriaSource = ac.source;
  if (Array.isArray(ac.replaced) && ac.replaced.length) {
    task.replacedCriteria = ac.replaced;
  }
  // Set only when the plan has AFTER MERGE lines; otherwise the field stays absent so existing records are unchanged.
  if (Array.isArray(ac.afterMergeChecks) && ac.afterMergeChecks.length) {
    task.afterMergeChecks = ac.afterMergeChecks.slice();
  }
}

// The P- answers of the request's own lines (plan-principles.js requestLines). Empty when there are none or the principles file is unreadable.
function citedInTaskText(task) {
  const rawLines = requestLines(task.promptContext && task.promptContext.rawText);
  if (!rawLines.length) return [];
  const read = readPrinciples({ repoRoot: task.generatedForRepoRoot || getConfig().repoRoot });
  if (!read || !read.principles.length) return [];
  return parsePrinciplesSection(['## Principles', ...rawLines].join('\n'), read.principles.map((p) => p.id)).principles;
}

// The first list wins an id; a later list only adds the ids it lacks.
function mergeAnswers(...lists) {
  const out = [];
  for (const p of lists.flat()) if (p && p.id && !out.some((o) => o.id === p.id)) out.push(p);
  return out;
}

// The answers of a skipped plan: the task text's, then those the planner gave earlier for this task. A retry skips the plan pass, so an answer dropped here could never be given again.
function answersForSkippedPlan(task) {
  const earlier = task.plan && Array.isArray(task.plan.principles) ? task.plan.principles : [];
  return mergeAnswers(citedInTaskText(task), earlier);
}

// The answers go in front of the CRITERIA block under '## Principles'; nothing is added when there are none.
function withCitedPrinciples(principles, text) {
  return principles.length ? `## Principles\n${principles.map((p) => `${p.id}: ${p.answer}`).join('\n')}\n\n${text}` : text;
}

// A skipped plan that adds a new non-Rust module needs a P-2 answer, from the task text or an earlier plan of this task. Without it the skip is refused and the plan pass runs.
// Only applies when the principles file is readable and names P-2 (P-4). Returns true when the skip is refused.
function refuseSkipForNewModule(task, text) {
  // A review refusal for a P-n that neither the task text nor an earlier plan answers refuses the skip too: the plan pass runs and answers it.
  const refused = refusedPrinciples(task);
  if (refused.length) {
    appendHistoryEvent(task, 'plan-skip-refused', `skip refused: the review refused the plan for not citing ${refused.join(', ')}, and neither the task text nor an earlier plan answers ${refused.join(', ')}; the plan pass runs and must answer it`);
    return true;
  }
  const repoRoot = task.generatedForRepoRoot || getConfig().repoRoot;
  const read = readPrinciples({ repoRoot });
  if (!read || !read.principles.some((p) => p.id === 'P-2')) return false;
  // A skip's text is only the checklist, which often names no new file: the task's own Files: line is read too.
  const newFiles = [...new Set([...plannedNewNonRustModules(text, repoRoot), ...taskNamedNewModules(task, repoRoot)])];
  if (!newFiles.length) return false;
  if (answersForSkippedPlan(task).some((p) => p.id === 'P-2')) return false;
  appendHistoryEvent(task, 'plan-skip-refused', `skip refused: the plan adds a new module (${newFiles.join(', ')}) and neither the task text nor an earlier plan answers P-2; the plan pass runs`);
  return true;
}

const PLAN_NOT_CITED_RE = /the plan did not cite (P-\d+)/g;
const REAL_PLAN_DONE_RE = /^(?:skipped plan pass|reused the prior plan|pre-dispatch gate)/;

// The P-ids the review's newest refusal named as not cited. The refusal counts only while no real plan pass (a plan-done that is not a skip, a reuse or a gate verdict) ran after it, and a P-n that the task text or an earlier plan answers is left out.
function refusedPrinciples(task) {
  const history = Array.isArray(task.history) ? task.history : [];
  let refusal = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const h = history[i];
    if (h && /the plan did not cite P-\d+/.test(String(h.detail))) { refusal = i; break; }
  }
  if (refusal === -1) return [];
  for (let i = refusal + 1; i < history.length; i += 1) {
    const h = history[i];
    if (h && h.stage === 'plan-done' && !REAL_PLAN_DONE_RE.test(String(h.detail))) return [];
  }
  const ids = [];
  for (const m of String(history[refusal].detail).matchAll(PLAN_NOT_CITED_RE)) { if (!ids.includes(m[1])) ids.push(m[1]); }
  const read = readPrinciples({ repoRoot: task.generatedForRepoRoot || getConfig().repoRoot });
  if (!read || !read.principles.length) return [];
  const answered = answersForSkippedPlan(task).map((p) => p.id);
  return ids.filter((id) => read.principles.some((p) => p.id === id) && !answered.includes(id));
}

// The plan pass a refused skip runs is told which P-n the review refused, so its '## Principles' answers them.
function withRefusedPrinciplesLine(task, prompt) {
  const ids = refusedPrinciples(task);
  if (!ids.length) return prompt;
  return `${prompt}\n\nThe review refused the plan for not citing ${ids.join(', ')}. Answer ${ids.join(', ')} under '## Principles', one 'P-n: <answer>' line each.`;
}

// Agentic-continuation plan reuse (2026-10-16): an adhoc task that already ran an agentic implement pass and was requeued as a continuation
// (isAgenticContinuation, priorPartialDiff) keeps its plan (lastGoodPlan survives the requeue) and its orientNotes, yet the plan pass ran again
// on every attempt -- and kept ending in 'Plan pass degenerate: truncated' (the extend-the-merged-doc task: six blocked attempts, ~33k-char prompt,
// reasoning ate the whole numPredict). The plan already exists, so no orient pass and no plan call are made. Only a plan this task's own earlier
// attempt wrote counts (bestPriorPlan), and only one that carries a CRITERIA: block, so the acceptance criteria the review holds the diff to
// are still derivable. The plan-critique re-plan (_planCritiqueRevised) is a deliberate second plan and is never short-circuited. Returns true
// when the plan was reused.
function reusePriorPlanForContinuation(task, attempt) {
  if (resolveSourceName(task) !== 'adhoc' || task.isAgenticContinuation !== true || task._planCritiqueRevised) return false;
  const plan = bestPriorPlan(task);
  if (!plan || parseCriteriaBlock(plan).length === 0) return false;
  // This path skips the plan pass and so its principles gate: once the gate has rejected a plan of this task, a plan it would still reject goes through the plan pass.
  const sentBack = (task.history || []).some((h) => h && h.stage === 'plan-rejected' && /Principles section|P-5/.test(String(h.detail)));
  if (sentBack && !passesGate(plan, { repoRoot: getConfig().repoRoot })) return false;
  // The reused plan's own Principles answers, plus the task text's and the earlier plan's for the ids it does not name. The plan text itself is not changed.
  const reuseRepoRoot = task.generatedForRepoRoot || getConfig().repoRoot;
  const read = readPrinciples({ repoRoot: reuseRepoRoot });
  const knownIds = read && read.principles.length ? read.principles.map((p) => p.id) : undefined;
  // A reused plan holding a bad P- line goes through the plan pass: an answer cannot replace a line inside the plan, so it would park every time.
  if (knownIds && citedLineProblem(plan, knownIds)) return false;
  const fromPlan = parsePrinciplesSection(plan, knownIds).principles;
  const principles = mergeAnswers(fromPlan, answersForSkippedPlan(task));
  task.plan = { ...(task.plan || {}), principles };
  task.planResponse = capPlanForTask(task, plan, appendHistoryEvent);
  task.lastGoodPlan = plan;
  if (process.env.AGENT_MANAGER_ADHOC_ACCEPTANCE !== 'false') applyPlanAcceptanceCriteria(task);
  recordPlan(attempt, { text: plan, seededFromPrior: true });
  appendHistoryEvent(task, 'plan-done', 'reused the prior plan for an agentic continuation -- no model call');
  return true;
}

// Deterministic-checklist plan skip (2026-11-18): an adhoc task whose acceptance criteria
// already arrive as a fully-specified checklist (>=3 items, each naming a repo path and a
// checkable literal/command/exit code) does not need a plan model call -- the criteria ARE
// the plan. Any item that fails the shape test keeps the plan pass running. The plan-critique
// re-plan (_planCritiqueRevised) is a deliberate second plan and is never skipped.
// Kill switch: AGENT_MANAGER_ADHOC_CHECKLIST_SKIP=false.
const DETERMINISTIC_PATH_RE = /(?:^|[\s`(])[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:js|ts|py|md|json|sh|yml|yaml)\b/;
const DETERMINISTIC_CHECK_RE = /`|\bexits?\s+(?:0|\d+)\b|\bexit code\b|\bequals?\b|\bcontains?\b|\bis\s+\d{3}\b/i;

function isDeterministicChecklist(task) {
  if (process.env.AGENT_MANAGER_ADHOC_CHECKLIST_SKIP === 'false') return false;
  if (resolveSourceName(task) !== 'adhoc' || task._planCritiqueRevised) return false;
  const { criteria } = resolveAcceptanceCriteria(task);
  if (criteria.length < 3) return false;
  return criteria.every((c) => DETERMINISTIC_PATH_RE.test(c) && DETERMINISTIC_CHECK_RE.test(c));
}

// Returns true when the plan pass was skipped (no model call); the criteria become the plan.
function skipPlanForDeterministicChecklist(task, attempt) {
  if (!isDeterministicChecklist(task)) return false;
  const { criteria } = resolveAcceptanceCriteria(task);
  const text = `CRITERIA:\n${criteria.map((c) => `- ${c}`).join('\n')}`;
  if (refuseSkipForNewModule(task, text)) return false;
  const principles = answersForSkippedPlan(task);
  const planText = withCitedPrinciples(principles, text);
  task.planResponse = capPlanForTask(task, planText, appendHistoryEvent);
  task.lastGoodPlan = planText;
  task.plan = { ...(task.plan || {}), principles };
  applyPlanAcceptanceCriteria(task);
  recordPlan(attempt, { text: planText, seededFromPrior: false });
  appendHistoryEvent(task, 'plan-done', `skipped plan pass: deterministic checklist (${criteria.length} items) -- ${criteria.map((c) => c.slice(0, 80)).join(' | ')}`);
  return true;
}

// Named-change plan skip: a lookup/substring check over the criteria text. A criterion has a
// verified named target when it contains a repo path token that exists (fileExists lookup, which
// also covers named test files) or a process.env.NAME expression. The plan is skipped only when
// EVERY criterion has at least one verified target; any criterion without one (e.g. "update the
// README usage section") keeps the plan pass running. Pure: fileExists is injected.
// Kill switch: AGENT_MANAGER_ADHOC_NAMED_SKIP=false.
const NAMED_PATH_RE = /(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z]{1,5}\b/g;
const NAMED_TEST_RE = /[\w./-]+\.test\.js/g;
const NAMED_ENV_RE = /process\.env\.[A-Z][A-Z0-9_]+/g;

function skipPlanForNamedChange(criteria, { fileExists } = {}) {
  const list = Array.isArray(criteria) ? criteria.filter((c) => typeof c === 'string' && c.trim()) : [];
  if (list.length === 0) return { skip: false, reason: 'no-criteria', targets: [], unmatched: [] };
  const exists = typeof fileExists === 'function' ? fileExists : () => false;
  const targets = [];
  const unmatched = [];
  for (const c of list) {
    const found = [];
    const pathTokens = new Set([...(c.match(NAMED_PATH_RE) || []), ...(c.match(NAMED_TEST_RE) || [])]);
    for (const tok of pathTokens) { if (exists(tok)) found.push(tok); }
    for (const env of (c.match(NAMED_ENV_RE) || [])) found.push(env);
    if (found.length === 0) unmatched.push(c); else targets.push(...found);
  }
  if (unmatched.length) return { skip: false, reason: 'unnamed-criterion', targets, unmatched };
  return { skip: true, reason: 'all-criteria-named', targets, unmatched };
}

// Returns true when the plan pass was skipped (no model call); the criteria become the plan.
// Every decision is recorded as a plan-skip-named-change history event (reason, targets, unmatched).
function applyNamedChangePlanSkip(task, attempt, fileExistsFn) {
  if (process.env.AGENT_MANAGER_ADHOC_NAMED_SKIP === 'false') return false;
  if (resolveSourceName(task) !== 'adhoc' || task._planCritiqueRevised) return false;
  const { criteria } = resolveAcceptanceCriteria(task);
  const repoRoot = getConfig().repoRoot;
  const fileExists = fileExistsFn || ((p) => {
    try { return fs.existsSync(require('path').join(repoRoot, p)); } catch (_) { return false; }
  });
  const d = skipPlanForNamedChange(criteria, { fileExists });
  const evt = d.skip ? 'plan-skipped-named-change' : 'plan-not-skipped-named-change';
  appendHistoryEvent(task, 'plan-skip-named-change', `${evt}: reason=${d.reason} targets=${JSON.stringify(d.targets)} unmatched=${JSON.stringify(d.unmatched.map((c) => c.slice(0, 120)))} criteria=${JSON.stringify(criteria.map((c) => c.slice(0, 120)))}`);
  if (!d.skip) return false;
  const text = `CRITERIA:\n${criteria.map((c) => `- ${c}`).join('\n')}`;
  if (refuseSkipForNewModule(task, text)) return false;
  const principles = answersForSkippedPlan(task);
  const planText = withCitedPrinciples(principles, text);
  task.planResponse = capPlanForTask(task, planText, appendHistoryEvent);
  task.lastGoodPlan = planText;
  task.plan = { ...(task.plan || {}), principles };
  applyPlanAcceptanceCriteria(task);
  recordPlan(attempt, { text: planText, seededFromPrior: false });
  appendHistoryEvent(task, 'plan-done', `skipped plan pass: named change (${criteria.length} items) -- ${d.targets.join(', ')}`);
  return true;
}

// A request that carries an exact patch is not planned (lib/exact-patch.js): the patch is the plan. A review that refused a
// plan for not citing a principle, which no text answers, parks it (parkUnansweredExactPatch).
function skipPlanForExactPatch(task, attempt) {
  if (resolveSourceName(task) !== 'adhoc' || !exactPatchOf(task) || refusedPrinciples(task).length) return false;
  const { criteria } = resolveAcceptanceCriteria(task);
  const principles = answersForSkippedPlan(task);
  const planText = withCitedPrinciples(principles, `Apply the exact patch in the request.\n\nCRITERIA:\n${criteria.map((c) => `- ${c}`).join('\n')}`);
  task.planResponse = capPlanForTask(task, planText, appendHistoryEvent);
  task.lastGoodPlan = planText;
  task.plan = { ...(task.plan || {}), principles };
  applyPlanAcceptanceCriteria(task);
  recordPlan(attempt, { text: planText, seededFromPrior: false });
  appendHistoryEvent(task, 'plan-done', 'skipped plan pass: exact patch');
  return true;
}

// A refused exact patch that lacks the P-n answer is parked, not planned: a plan call cannot change the patch, and on a long
// patch request it ends "truncated" and the patch is never built. Seen 2026-12-31, merge rule step 1.
function parkUnansweredExactPatch(task) {
  if (resolveSourceName(task) !== 'adhoc') return null;
  const ids = refusedPrinciples(task);
  if (!ids.length || !exactPatchOf(task)) return null;
  const want = ids.map((id) => `'${id}: <answer>'`).join(' and ');
  task.needsClarification = { reason: 'principle-answer-missing', openQuestions: `The review refused this finished patch because nothing answers ${ids.join(', ')}. A plan cannot change the patch. In your answer, start a line with ${want}; the patch is then built as it is.` };
  appendHistoryEvent(task, 'needs-clarification', `principle-answer-missing: the exact patch is not planned; no line answers ${ids.join(', ')}`);
  return { blocked: false, needsClarification: true };
}

// A skipped plan passed no gate, so the P- lines it carries go through it here: a bad one parks before the build, not at review after it.
function parkBadCitedLine(task) {
  const read = readPrinciples({ repoRoot: task.generatedForRepoRoot || getConfig().repoRoot });
  if (!read || !read.principles.length) return null;
  const problem = citedLineProblem(task.planResponse, read.principles.map((p) => p.id));
  if (!problem) return null;
  task.needsClarification = { reason: problem.reason, openQuestions: `${problem.reason}: ${problem.detail} Write the corrected line in your answer; it replaces the old one.` };
  appendHistoryEvent(task, 'needs-clarification', problem.reason);
  return { blocked: false, needsClarification: true };
}

async function runPlanPass(task, {
  maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, projectSearchFetch, attempt,
  runOrientPassFn = runOrientPass, recordModelCall, fileExistsFn, orientReuseFn = decideOrientReuse,
}) {
  const parked = parkUnansweredExactPatch(task);
  if (parked) return parked;
  const skipped = skipPlanForExactPatch(task, attempt) || reusePriorPlanForContinuation(task, attempt)
    || skipPlanForDeterministicChecklist(task, attempt) || applyNamedChangePlanSkip(task, attempt, fileExistsFn);
  if (skipped) return parkBadCitedLine(task) || { blocked: false };
  // Plan-cap context derived once per pass and threaded to every plan write site below.
  const { ruleId, expectedDisposition } = derivePlanCapContext(task);
  // 2026-08-25, root-caused live via a real blocked research_task (Toregem BioPharma
  // trial lookup): researchPlanPrompt's own header used to call the research plan pass
  // "intentionally throwaway" and never gave it tool access -- so it could (and did)
  // invent a plausible-looking-but-fake registry ID and site with nothing to check it
  // against, before any real research had happened. That fabrication then leaked into
  // review as if it were a verified requirement (buildVerdictPrompt hands the reviewer
  // task.planResponse directly), and three straight implement attempts got rejected for
  // "failing" to reproduce a record that never existed. Same class of fix as
  // draftResearchImplement's own WebSearch/WebFetch grant: give the PLAN pass real tool
  // access too, for research_task only, so any specific fact-like claim it makes (an
  // ID, a date, a site) has actually been looked up, not guessed. Scoped narrowly to
  // task.domain === 'research' -- every other source's plan pass is unaffected, kept as
  // a plain no-tool completion exactly as before.
  const researchPlanTools = buildResearchPlanTools(task);
  // arch_discovery / arch_import are GENERATORS registered emptyApproval:true -- their
  // own plan prompt explicitly invites "found nothing" as the correct answer, and an
  // empty implement already auto-approves as "no candidates -- nothing to apply". An
  // empty PLAN is just the terser form of that same conclusion. Confirmed live:
  // arch-discovery-community-11 (src/gpu-guard.js + its test, a clean well-documented
  // utility with no real architectural friction) blocked TWICE on "Plan pass
  // degenerate: empty", while community-10 -- same no-friction outcome -- only passed
  // because its model happened to write a 646-char "nothing found" paragraph before
  // the (also-empty) implement pass carried it to the auto-approve path. Without this,
  // every clean community is a coin-flip between those two fates. Candidate-
  // FULFILLMENT sources (arch_review, observability_fix, ...) are excluded: they have a
  // specific candidate to implement, so an empty plan there is a genuine model failure.
  // advisoryProse sources (pipeline_forensics, staleness_audit, observability_review, ...)
  // produce a prose report/verdict, not a code diff -- the plan pass's QUERY-line output is
  // supplementary grounding, never a required artifact, and critique is already skipped for
  // them (runCritiqueAndRevision). An empty plan roll must not block the whole draft:
  // confirmed live 2026-09-01, the pipeline_forensics study of the "empty-degenerate-draft"
  // signature blocked at "Plan pass degenerate: empty" -- a 1400-token plan budget spent on
  // the think trace against a 26KB evidence prompt -- so the report pass (which PR #64 gave
  // a real 16K budget) never ran at all. Let it fall through to implement, same as the
  // emptyApproval generators below.
  const allowEmptyPlan = computeAllowEmptyPlan(task);
  // Fix 1/2 (2026-08-31, bra-1788142124203): for adhoc tasks, gate the plan on real
  // substance and, when a prior attempt on this same task already produced a good plan,
  // seed the pass with it rather than cold-roll every retry. Scoped to adhoc -- the
  // domain the incident lives in; other sources' plan passes are unchanged. Never blocks
  // on its own: a thin plan with no prior plan to fall back on still proceeds (with a
  // note), exactly as before -- the implement tiers, not this gate, decide feasibility.
  const { substanceGated, seedPlan } = computeSubstanceGate(task);

  // Grounded plan (2026-09-04): give the adhoc plan pass real repo content -- the files the
  // task names + a grep on its identifiers -- so it stops inventing paths/symbols.
  // Deterministic, no LLM. Kill switch AGENT_MANAGER_ADHOC_PLAN_GROUNDING=false.
  let grounding = null;
  if (substanceGated) {
    const sizeRepo = getConfig().repoRoot;
    task._fileSizes = namedFileSizes([task.title, task.promptContext && task.promptContext.rawText], { repoRoot: sizeRepo, readFile: stackedFileReader(task, sizeRepo) }).lines;
  }
  if (substanceGated && process.env.AGENT_MANAGER_ADHOC_PLAN_GROUNDING !== 'false') {
    try { grounding = buildPlanGrounding(task); } catch (err) { console.warn(`[adhoc-plan] buildPlanGrounding failed, proceeding without grounding | task=${task.id} | ${err.message} | ${err.stack}`); grounding = null; }
    if (grounding) {
      task._planGrounding = grounding.text;
      task.planWasGrounded = true;
      // Persisted on the draft record (not transient): the exact grounding text the plan pass saw, and the source it came from.
      task.generationGroundingText = grounding.text;
      task.generationGroundingSource = (Array.isArray(grounding.anchorPaths) && grounding.anchorPaths.length) ? grounding.anchorPaths.join(', ') : 'plan-grounding';
    }
  }

  // Agentic orient pass (component 3): when the task names something concrete but the
  // deterministic grounding did NOT already fully cover it, read the surrounding code with
  // read-only tools before planning. runOrientPass skips itself (0 GPU) when grounding
  // already covers the task or when there's nothing concrete to orient on. Kill switch
  // AGENT_MANAGER_ADHOC_ORIENT=false.
  let orientResult = null;
  if (substanceGated && grounding && process.env.AGENT_MANAGER_ADHOC_ORIENT !== 'false') {
    try {
      // Orient notes of an earlier attempt are reused when neither the task text nor a file they cite changed on the base (src/orient-reuse.js): a retry
      // does not read the same code again. The check never throws; anything it cannot establish means orient again.
      const reuse = orientReuseFn(task, { repoRoot: getConfig().repoRoot });
      if (reuse && reuse.reuse) {
        orientResult = { skipped: false, notes: task.orientNotes, turnsUsed: 0, reused: true };
        task._planGrounding = task.orientNotes;
        task.oriented = true;
        recordOrient(attempt, { turnsUsed: 0, skipped: false });
        appendHistoryEvent(task, 'orient-done', reuse.why);
      } else {
        const orient = await runOrientPassFn(task, { grounding, maybeLocked });
        orientResult = orient;
        recordOrient(attempt, { turnsUsed: orient.turnsUsed, skipped: orient.skipped });
        appendHistoryEvent(task, 'orient-done', orient.skipped ? 'skipped (grep-covered)' : `${orient.turnsUsed} turn(s)`);
        if (!orient.skipped && orient.notes) {
          task._planGrounding = orient.notes;   // richer than the deterministic text
          task.orientNotes = orient.notes;      // persisted -- fed to the write-agentic pass, visible for debugging
          task.oriented = true;
          // What the notes were written against, so a later attempt can tell whether they still hold (null when the repo is not a git checkout: then never reused).
          task.orientBaseSha = reuse && reuse.baseSha ? reuse.baseSha : null;
          task.orientTextHash = reuse && reuse.textHash ? reuse.textHash : null;
        }
      }
    } catch (e) {
      if (isForgePause(e)) throw e;   // the Forge family holds the GPU: pause the whole draft (it resumes later) -- never degrade to 'skipped'
      appendHistoryEvent(task, 'advisory', `orient pass errored (non-fatal): ${String(e && e.message || e).slice(0, 160)}`);
    }
  }

  // Context provenance stamp (2026-11-03): which grounding sources fed this draft.
  // Pure module, deterministic, serialized size under 2048 bytes. Kill switch:
  // AGENT_MANAGER_CONTEXT_PROVENANCE=false (default on). Failure is swallowed.
  if (process.env.AGENT_MANAGER_CONTEXT_PROVENANCE !== 'false') {
    try {
      const { buildContextProvenance } = require('./lib/context-provenance.js');
      // `grounding` is the OBJECT from buildPlanGrounding ({ text, anchorPaths, grepHits }); task._planGrounding is only its text (a string) and is deleted below.
      task.contextProvenance = buildContextProvenance({ grounding, orient: orientResult, task, substanceGated });
    } catch (e) {
      console.warn(`[local-draft] context-provenance failed for ${task.id}: ${e.message}`);
      appendHistoryEvent(task, 'advisory', `context-provenance failed (non-fatal): ${String(e && e.message || e).slice(0, 160)}`);
    }
  }

  // Hub status grounding (2026-09-09) -- see hub-status-grounding.js's own header for the
  // real incident this closes. Cheap/deterministic like buildPlanGrounding above; null for
  // any non-decomposed task, so this is a no-op for the overwhelming majority of tasks.
  try { task._hubStatusGrounding = buildHubStatusGrounding(task); } catch { task._hubStatusGrounding = null; }

  if (seedPlan) task._seedPlan = seedPlan;
  const basePlanPrompt = buildPlanPrompt(task);
  delete task._seedPlan; // transient -- the seed is baked into planPrompt now; never persist it
  delete task._planGrounding; // transient -- baked into planPrompt; planWasGrounded persists
  delete task._hubStatusGrounding; // transient -- baked into planPrompt

  // FF-2: code-change plans (adhoc, candidate fixes) get the owner's principles; scanner and verdict "plans" do not.
  const { loaded: principles, prompt: principledPrompt } = preparePlanPrompt(task, basePlanPrompt, {
    applies: (substanceGated || isCandidateFulfillmentSource(task.source)) && task.domain !== 'research',
    repoRoot: getConfig().repoRoot, appendHistoryEvent,
  });
  const planPrompt = withRefusedPrinciplesLine(task, principledPrompt);
  delete task.plan; // a fresh plan never keeps an earlier plan's answers

  // Extra output room for the section's lines.
  const planNumPredict = computePlanNumPredict(task) + (principles ? 60 * principles.principles.length : 0);
  // callPlan closure + planLen (HUB0094 · 2/2): extracted from this function into
  // buildCallPlan above -- same behavior, now a single named unit.
  const { callPlan, planLen } = buildCallPlan(task, { maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, planPrompt, planNumPredict, researchPlanTools, allowEmptyPlan, attempt });

  // Initial roll + recordModelCall bookkeeping (HUB0094 · 2/2): extracted into
  // executePlanRolls above -- same behavior, now a single named unit.
  const rolls = await executePlanRolls(callPlan, planLen, { substanceGated, recordModelCall, task });
  let planResult = rolls.planResult;
  const totalAttempts = rolls.totalAttempts;
  const reRolled = rolls.reRolled;

  // Degenerate guard + thin re-roll/seed-fallback dispatch (HUB0094 · 2/2): extracted
  // into handlePlanResult above -- same behavior, same recordPlan/appendHistoryEvent
  // order, now a single named unit. Returns { blocked: ... } on a degenerate roll.
  const handled = await handlePlanResult(task, attempt, {
    planResult, totalAttempts, reRolled, seedPlan, substanceGated, callPlan, recordModelCall, grounding, ruleId, expectedDisposition,
  });
  if (handled && handled.blocked) return handled;
  planResult = handled.planResult;
  const stillThin = handled.stillThin;
  const seededFromPrior = handled.seededFromPrior;
  // The uncapped text of the accepted roll: the plan cap may cut the Principles section.
  let acceptedPlanText = seededFromPrior ? seedPlan : planResult.response;

  // Import-binding cap (HUB0159 · 2/3): a plan whose wiring step shows no verbatim
  // require/import line -- or that spreads bindings across multiple steps -- is a
  // wiring plan, not a feature plan. Exactly ONE re-plan: re-roll at RETRY_TEMPERATURE
  // and take that roll; if the second roll ALSO trips the cap, accept it. The guard on
  // task._importBindingReplanned (set BEFORE the re-roll) means a legitimate plan is
  // accepted on the second attempt and never dropped forever, and no second re-plan can
  // ever happen even if runPlanPass re-enters for the same task. When the check finds
  // no problem (null -- including every non-adhoc source), control falls through to the
  // acceptance-criteria step below with no side effects.
  const bindingProblem = planImportBindingProblem(task);
  if (bindingProblem && !task._importBindingReplanned) {
    task._importBindingReplanned = true;
    appendHistoryEvent(task, 'plan-rejected', `import-binding cap: ${bindingProblem.code}`);
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const reRoll = await callPlan(RETRY_TEMPERATURE);
    if (recordModelCall) {
      recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: reRoll, source: task.source, stage: 'plan' });
    }
    // A degenerate re-roll carries no usable plan -- keep the previous one.
    if (!reRoll.degenerate) {
      acceptedPlanText = reRoll.response;
      task.planResponse = capPlanForTask(task, reRoll.response, appendHistoryEvent, ruleId, expectedDisposition);
      // Keep the seed source (lastGoodPlan) consistent with the plan we now accept.
      if (!planIsThin(reRoll.response)) task.lastGoodPlan = reRoll.response;
    }
    if (planImportBindingProblem(task)) {
      appendHistoryEvent(task, 'plan-accepted-after-rejection', `import-binding cap: ${bindingProblem.code}`);
    }
  }

  // FF-2: no Principles section -> one send-back, then needs-clarification.
  if (principles) {
    const gate = await enforcePrinciples(task, {
      loaded: principles, planText: acceptedPlanText, appendHistoryEvent, isThin: planIsThin,
      repoRoot: task.generatedForRepoRoot || getConfig().repoRoot,
      replan: async (problem) => {
        const again = buildCallPlan(task, { maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, planPrompt: sendBackPrompt(planPrompt, problem), planNumPredict, researchPlanTools, allowEmptyPlan, attempt, sendBack: true });
        const startedAt = new Date().toISOString();
        const startMs = Date.now();
        const second = await again.callPlan(RETRY_TEMPERATURE);
        if (recordModelCall) recordModelCall({ taskId: task.id, model: labelFor(task), startedAt, latencyMs: Date.now() - startMs, result: second, source: task.source, stage: 'plan' });
        return second;
      },
    });
    if (gate.needsClarification) return { blocked: false, needsClarification: true };
    if (gate.replacement) {
      task.planResponse = capPlanForTask(task, gate.replacement, appendHistoryEvent, ruleId, expectedDisposition);
      if (!planIsThin(gate.replacement)) task.lastGoodPlan = gate.replacement;
    }
  }

  // Acceptance criteria (2026-09-04): a "definition of done" the implement + review are
  // held to. From promptContext.acceptanceCriteria if the caller gave one, else the
  // trailing CRITERIA: block the plan pass was asked to write. Kill switch
  // AGENT_MANAGER_ADHOC_ACCEPTANCE=false.
  if (substanceGated && process.env.AGENT_MANAGER_ADHOC_ACCEPTANCE !== 'false') applyPlanAcceptanceCriteria(task);

  // Harness-search grounding step (HUB0079 2/3): extracted from this function into
  // runHarnessSearchStep above -- same behavior, now unit-testable in isolation (which
  // sources trigger a harness search is decided entirely in there). Replaces the
  // per-source branches this used to be (project_search, arch_import,
  // pipeline_self_audit, pipeline_health_audit, ui_visibility_audit, staleness_audit).
  // Its return value carries the runner's networkUnavailable short-circuit when the
  // harness could not be reached; null when no harness applies to this source.
  const hs = await runHarnessSearchStep(task, projectSearchFetch, archImportFetch);
  if (hs && hs.networkUnavailable) return { blocked: true, blockedReason: 'network_unavailable', networkUnavailable: true };
  return { blocked: false };
}

// Deterministic script-extract move short-circuit (2026-09-07, "Ghost in the Machine"
// concept, Grimmethy: "Build the thing please" -- real incident: a script-extract
// decompose move-child (tasks-and-branches.js) was left to the model as a text-
// generation task even though this exact extraction is 100% mechanical. The model
// reinvented a worse, hand-rolled Python brace-scanner, got 8 of 26 symbols right, ran
// out of context, and correctly escalated rather than claim false success -- but every
// one of the 26 resolves cleanly via script-extract.js's real V8-parser oracle, confirmed
// live by re-running it against the actual file). file-decompose-to-hub.js's
// validatePlan() already ran this exact check at plan-validation time and only stamps
// promptContext.deterministicApply when every symbol resolved cleanly THEN -- this
// re-resolves against CURRENT file content (an earlier stacked move on the same branch
// may have already changed it) rather than trusting a stale plan-time snapshot, and
// falls through to the normal model-driven path (returns null) if anything has drifted
// since, exactly the same "advisory-only, never trust a stale check" discipline
// staticCheckMove's own .py path already uses. Placed even before runPlanPass (unlike
// tryDeterministicLiteralEdit below, which still lets a plan pass run) since there is no
// judgment call left at all for this move kind -- skipping the plan/orient passes too,
// not just implement.
// Deterministic ONE-PASS decompose ([[hub-task-integration]], spec Docs/hub-task-independent-
// merge.md Tier 1, 2026-09-09). Same idea as tryDeterministicScriptExtractEdit above but for
// a WHOLE fully-mechanical HTML file-decompose: file-decompose-to-hub.js files one task with
// promptContext.deterministicApply='one-pass-decompose' + moves:[{newFile,symbols}] instead
// of a stacked hub of N move children + a wiring child. This produces every new module file
// + the reduced source + the <script> wiring as one Group-B change set, no model call, and
// captures the real diff against fresh origin/<main> -- so the split lands as ONE verified
// commit that can't go days-stale. Falls through (returns null) if any symbol no longer
// resolves cleanly against the current file.
// Deterministic ONE-PASS CommonJS decompose ([[hub-task-integration]], 2026-09-09). The
// src/*.js analogue of tryDeterministicOnePassDecompose above: file-decompose-to-hub.js
// files one task with promptContext.deterministicApply='node-module-decompose' when every
// move is a self-contained cluster of top-level function declarations. decompose-node-
// module.js produces every new module (require lines + moved fns verbatim + module.exports)
// + the reduced source (moved fns gone, `const { ... } = require('./<mod>.js')` added,
// module.exports untouched) as one Group-B change set, no model call. Falls through
// (returns null) if a symbol no longer resolves or a move stopped being self-contained
// against the current file, or if any produced file fails `node --check`.
// Deterministic ONE-PASS Flask-Blueprint decompose ([[hub-task-integration]], 2026-09-09).
// The .py analogue of the two functions above: file-decompose-to-hub.js files one task
// with promptContext.deterministicApply='blueprint-decompose' when every move is a
// flask-blueprint route group. decompose-flask-blueprint.js (AST via scripts/decompose-
// blueprint-extract.py) produces every new routes/<x>.py + the reduced app.py (spans
// removed AND register_blueprint wired) as one Group-B change set, py_compile-verified,
// zero model calls. This is what the local 27B kept failing at -- it burns its whole turn
// budget orienting on a large app.py and runs out before the edits (the 2026-09-09
// blueprint hub: ~4 attempts per child, brain-dump failed all 6). Falls through (returns
// null) on any drift / compile failure / empty diff.
// Deterministic find/replace short-circuit (2026-08-23, Grimmethy: "build it" -- caught
// live via a Grill-skills adhoc task exhausting both retries because the model couldn't
// reliably reproduce a 4362-char fixedLiterals block character-for-character in a JSON
// string, despite the exact find text AND the exact replace content both already being
// fully specified in the task itself -- there was never any real judgment call for a
// model to make, only a copy-accuracy risk). When a task's promptContext gives
// file+find+exactly-one-fixedLiterals-block all fully spelled out, the correct
// groupBJsonInstructions edit directive is 100% determined already -- constructing it
// directly in code guarantees an exact match every time and skips a model call (and its
// failure mode) entirely. Domain/source-agnostic and placed before the adhoc branch so an
// adhoc-shaped task authored this way never even reaches the expensive Claude agentic
// tiers for something that needed zero real reasoning. Returns the finished draftTask
// result when it constructed the edit directly, else null.
// Critique + revision: a second, independent model call reviews the drafter's own
// implement output before it ever reaches the review queue. Mutates task.critiqueOutcome
// (and, when issues were flagged, task.critiqueText / task.implementResponse /
// task.revisionApplied) and emits the critique-done history event.
//
// Skipped for advisoryProse sources (2026-08-25, "look for other opportunities" to
// shave draft-side time -- observability_review/performance_review dominate ALL
// draft-side wall-clock time across this pipeline's history by volume, 1341+453 runs).
// Measured against real historical data before changing this: critique was a
// measurable no-op (NO ISSUES FOUND or the critique call itself degenerating, either
// way changing nothing) 90.9% of the time for observability_review and 94.9% for
// performance_review -- 12.2 combined hours of real wall-clock time spent on a
// self-review pass whose own output almost never mattered, for exactly the source
// TYPE this makes the most sense for: an advisoryProse draft is a short prose verdict
// or a small fixed-format candidate block, not a code diff -- the failure modes
// critique exists to catch (a missed edge case, a wrong assumption baked into a code
// change) don't really apply to "did I phrase this false-positive explanation
// correctly," and the SAME judgment already goes through the full independent
// majority-vote review immediately afterward regardless, providing the actual
// "catch a bad verdict" safety net this critique pass was redundantly duplicating.
// Unlike the cheap-model experiment from the same investigation (which changed WHICH
// model does the judgment and measurably made it worse), this changes nothing about
// model choice or the judgment itself -- it only removes a self-review layer already
// shown, on real data, to almost never do anything.
// Token budget for the implement pass: how many tokens it may generate (implNumPredict),
// the context window that has to hold prompt + thinking trace + that output (implNumCtx),
// whether the task carries fixedLiterals to transcribe verbatim (hasFixedLiterals), and
// whether an empty implement response is a valid answer for this source
// (allowEmptyImplement). Pure -- derived from the task and the built implement prompt.
// Post-processing for the five candidate-fulfillment sources only, which are the only
// ones with a `{"mode":"split"}` path and with fetchedFiles to verify a find against.
// Mutates task (candidateSplitProposals / implementResponse) and emits the implement-done
// or blocked history event. Returns { done: true, result } when it fully resolved the
// task (a valid split, or a blocked invalid split), else { done: false } so the caller
// falls through to critique.
// A Group B `find` that differs from the file only by typographic characters (curly quotes, en/em dashes, non-breaking spaces -- the
// model writes straight quotes, or a literal \u201c escape, for the file's real “ ”) is rewritten to the file's real text, and the
// replacement gets the same characters back. See lib/find-canonicalize.js (PF function-length-fix-ac-3). Runs on the implement output
// and again on any retry, before the verbatim-find check below would reject it.
function canonicalizeImplementFinds(task) {
  try {
    const canon = canonicalizeEdits(task.implementResponse, task.promptContext && task.promptContext.fetchedFiles);
    if (!canon.changed) return;
    task.implementResponse = canon.text;
    appendHistoryEvent(task, 'advisory', `canonicalized ${canon.fixes.length} find string(s) to the file's real typography: ${canon.fixes.map((f) => `${f.file} (${f.changedChars} char(s))`).join(', ')}`);
  } catch (e) {
    console.warn('[local-draft] find canonicalization failed (advisory):', (e && e.message) || e);
  }
}

async function finalizeCandidateFulfillment(task, {
  maybeLocked, maybeLockedOn, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink,
}, { implResult, implPrompt, hasFixedLiterals, implNoThink, implNumPredict, implNumCtx, allowEmptyImplement, attempt }) {
  let split = parseCandidateSplit(task.implementResponse);
  // Too-few-sub-candidates retry (class C, arch-review-ac-180): the model said mode "split" but gave ONE child that restated the whole
  // single-file candidate (and itself spanned two files, against the prompt's own one-file-per-piece rule). That is a fixable answer, not
  // a dead end -- ask once, naming the rule, before blocking for a human. Any later failure blocks exactly as before. The flag is not a
  // clean-slate field, so a re-admitted task is not retried forever.
  if (split && split.invalid && split.tooFew && !task.splitTooFewRetried) {
    task.splitTooFewRetried = true;
    const correction = `Your previous answer was mode "split" but only ${split.usable} of ${split.proposed} sub-candidate(s) were usable. A split needs AT LEAST 2 sub-candidates, each with a title, problem and solution, each touching exactly ONE file, listed in the order they must be applied (use dependsOn when a later piece needs an earlier one). For example: (1) create the new module, then (2) rewire the original file to use it. Do not put the whole job in a single sub-candidate.`;
    task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
    task.priorRejectionFeedback.push(correction);
    const retryResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt: `${implPrompt}\n\n${correction}`, think: profileSupportsThink && !implNoThink, temperature: RETRY_TEMPERATURE, numPredict: implNumPredict, numCtx: implNumCtx, allowEmpty: allowEmptyImplement, source: task.source, taskId: task.id, stage: 'implement-retry', isDraft: true }), 'implement-retry');
    if (!retryResult.degenerate) {
      task.implementResponse = retryResult.response;
      split = parseCandidateSplit(task.implementResponse);
    }
    appendHistoryEvent(task, 'implement-retry', `split had ${split && split.tooFew ? split.usable : 'too few'} usable sub-candidate(s) -- retried once asking for at least 2, one file each${retryResult.degenerate ? ' (retry degenerate, original answer kept)' : ''}`);
  }
  // 2026-11-04: truncated split retry (arch-review-ac-70, arch-review-ac-395). When parseCandidateSplit returns
  // { truncated: true, candidates } we use the recovered candidates directly (no retry needed). When it returns
  // { invalid: true, reason } with a split marker but no recoverable candidates, retry with reduced split size
  // (ask for fewer sub-candidates, each shorter) up to MAX_SPLIT_TRUNCATION_RETRIES times before blocking.
  if (split && split.invalid && split.reason && split.reason.includes('truncated or malformed') && !task.splitTruncationRetried) {
    const maxRetries = SPLIT_TRUNCATION_MAX_RETRIES;
    let retryCount = 0;
    while (retryCount < maxRetries) {
      retryCount += 1;
      task.splitTruncationRetried = retryCount;
      const correction = `Your previous implement response was truncated mid-JSON (ran out of output budget) while attempting mode "split". This retry asks for FEWER sub-candidates (max 2, down from whatever you tried before) and SHORTER descriptions -- each sub-candidate must fit in under 200 words total (title + problem + solution + benefits combined). Do not list more than 2 sub-candidates. Keep each one concise. Example shape: {\"mode\":\"split\",\"candidates\":[{\"title\":\"Short title\",\"problem\":\"One sentence.\",\"solution\":\"One sentence.\",\"benefits\":\"One sentence.\"},{\"title\":\"Another short title\",\"problem\":\"One sentence.\",\"solution\":\"One sentence.\",\"benefits\":\"One sentence.\"}]}`;
      task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
      task.priorRejectionFeedback.push(correction);
      const retryResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt: `${implPrompt}\\n\\n${correction}`, think: profileSupportsThink && !implNoThink, temperature: RETRY_TEMPERATURE, numPredict: implNumPredict, numCtx: implNumCtx, allowEmpty: allowEmptyImplement, source: task.source, taskId: task.id, stage: 'implement-retry', isDraft: true }), 'implement-retry');
      if (!retryResult.degenerate) {
        task.implementResponse = retryResult.response;
        const retrySplit = parseCandidateSplit(task.implementResponse);
        if (retrySplit && !retrySplit.invalid && !retrySplit.truncated) {
          split = retrySplit;
          break; // Success -- valid split recovered
        }
        if (retrySplit && retrySplit.truncated && retrySplit.candidates && retrySplit.candidates.length >= 1) {
          split = retrySplit;
          break; // Success -- recovered candidates
        }
        // Still truncated or invalid -- continue retrying
      }
    }
    if (split && split.invalid) {
      appendHistoryEvent(task, 'implement-retry', `split response truncated on all ${retryCount} retry attempt(s) -- no complete sub-candidates recoverable, giving up`);
    } else if (split && (split.truncated || split.candidates)) {
      appendHistoryEvent(task, 'implement-retry', `split response truncated but recovered ${split.candidates ? split.candidates.length : '?'} candidate(s) after ${retryCount} retry attempt(s)`);
    }
  }
  if (split) {
    const pc = task.promptContext || {};
    const atSplitCap = (pc.splitDepth || 0) >= 1;
    // A noCandidateSplit source's candidate is already a decomposition, EXCEPT when the
    // deterministic pre-split gate (nextCandidateFulfillmentTask) marked it too broad to
    // land in one diff -- that split IS wanted. But a candidate already at Split-Depth >= 1
    // is never re-split, whatever the source: the hard recursion stop.
    const entry = getRegisteredSource(resolveSourceName(task));
    const splitBlocked = atSplitCap || (entry && entry.noCandidateSplit && !pc.mustPreSplit);
    // A source can register a `premiseCheck(task, {call, maybeLockedOn})` -- generic,
    // source-agnostic hook, same convention as `noCandidateSplit` above -- run BEFORE a
    // split is honored, never after: this is the fan-out point, so it's the cheapest place
    // to stop a candidate whose Problem statement makes a checkable claim about the
    // codebase that the fetched content contradicts (arch-import-premise-check.js in the
    // hygiene plugin; see AC-8, which split into 3 children before anyone checked its
    // premise was false). Skipped once splitBlocked is already true -- cheapest check first.
    if (!splitBlocked && entry && typeof entry.premiseCheck === 'function') {
      let premise;
      try {
        premise = await entry.premiseCheck(task, { call: resolvedLocalCall, maybeLockedOn });
      } catch (e) {
        if (isForgePause(e)) throw e;   // the Forge family holds the GPU: pause the whole draft (it resumes later) -- never degrade to 'skipped'
        // AC-170: log the swallowed premiseCheck exception so operators can see it.
        // entry.name / entry.sourceName are not confirmed present; fall back to constructor name.
        console.error(`[premiseCheck] task=${task.id || task.name || 'unknown'} source=${entry.name || entry.sourceName || entry.constructor?.name || 'unknown-source'} error=${e?.message ?? String(e)}`, e?.stack);
        premise = null; // advisory mechanism -- a throwing premiseCheck must never block a real split
      }
      if (premise && premise.verdict === 'invalid-premise') {
        const reason = `Invalid premise: ${String(premise.reason || '(no detail)')}`.slice(0, 500);
        recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: reason });
        appendHistoryEvent(task, 'blocked', reason);
        return { done: true, result: { succeeded: true, blocked: true, blockedReason: reason } };
      }
    }
    // A blocked split used to stop here, "for a human to narrow the fix" -- PropertyForager function-length-fix-ac-2 (a candidate that
    // proposed four extractions), arch-review-ac-6 (a Split-Depth 1 sub-candidate still too big). Agent-manager already has a system
    // for work that is too big for one pass: a coordinator hub of ordered adhoc sub-tasks (see apply-adhoc-diff.js). Route the
    // well-formed split there; the review pass judges it as it does any candidate split (coverage of the original), and apply
    // (apply-core.js writeArtifact) queues the pieces. The doc-split's re-split loop cannot recur: children are adhoc tasks that
    // produce real diffs and carry `decomposedFrom`, which marks them as leaves. AGENT_MANAGER_CANDIDATE_SPLIT_TO_HUB=false restores
    // the old block.
    if (splitBlocked && !split.invalid && candidateSplitToHubEnabled()) {
      const childDepth = (pc.splitDepth || 0) + 1;
      task.candidateSplitProposals = split.candidates.map((c) => ({ ...c, splitDepth: childDepth }));
      task.candidateSplitRoute = 'hub';
      const why = atSplitCap ? 'a Split-Depth >= 1 sub-candidate' : 'a source whose candidates are already decompositions';
      recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: `too large for one pass (${why}) -- split into ${split.candidates.length} piece(s) routed to a coordinator hub` });
      appendHistoryEvent(task, 'implement-done', `${implResult.attempts} attempt(s), too large for one pass (${why}) -- ${split.candidates.length} piece(s) routed to a coordinator hub: ${split.candidates.map((c) => c.title).join('; ')}`);
      concludeDraft(task);
      return { done: true, result: { succeeded: true, blocked: false } };
    }
    if (splitBlocked) {
      const reason = atSplitCap
        ? 'implement pass tried to split a sub-candidate that is already a one-level decomposition (Split-Depth >= 1) -- blocked for a human to narrow the fix'
        : 'implement pass tried to split a candidate that must be implemented directly (this source does not allow re-splitting) -- blocked for a human to narrow the fix';
      recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: reason });
      appendHistoryEvent(task, 'blocked', reason);
      return { done: true, result: { succeeded: true, blocked: true, blockedReason: reason } };
    }
    if (split.invalid) {
      recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: `invalid candidate split: ${split.reason}` });
      appendHistoryEvent(task, 'blocked', split.reason);
      return { done: true, result: { succeeded: true, blocked: true, blockedReason: split.reason } };
    }
    const childDepth = (pc.splitDepth || 0) + 1;
    task.candidateSplitProposals = split.candidates.map((c) => ({ ...c, splitDepth: childDepth }));
    recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: `split into ${split.candidates.length} sub-candidate(s)` });
    appendHistoryEvent(task, 'implement-done', `${implResult.attempts} attempt(s), split into ${split.candidates.length} sub-candidate(s): ${split.candidates.map((c) => c.title).join('; ')}`);
    concludeDraft(task);
    return { done: true, result: { succeeded: true, blocked: false } };
  }
  canonicalizeImplementFinds(task);
  const anchorSnippet = extractCandidateSnippet(task.promptContext && task.promptContext.body);
  const unverified = findUnverifiedEdit(
    task.implementResponse,
    task.promptContext && task.promptContext.fetchedFiles,
    { anchorSnippet, declaredFiles: (task.promptContext && task.promptContext.files) || [] },
  );
  if (unverified) {
    let correction;
    if (unverified.problem === 'files-incomplete') {
      correction = `This candidate's "Files:" line names ${unverified.declared.length} files that all need changes: ${unverified.declared.join(', ')}. Your previous attempt only edits ${unverified.declared.filter((f) => !unverified.missing.includes(f)).join(', ') || '(none of them)'} and leaves ${unverified.missing.join(', ')} untouched. Add the edit(s) to ${unverified.missing.join(' and ')} that the Solution describes -- the change is not complete without them.`;
    } else if (unverified.problem === 'helper-not-wired') {
      correction = `Your previous attempt defines \`${unverified.helper}\` in ${unverified.file} but nothing ever calls it -- neither another edit in your diff nor the file's existing code. A new helper that is never invoked is a no-op. Add the edit that actually calls \`${unverified.helper}\` at the site the candidate's Solution describes (and, if the Solution says to, the edit that clears/resets any field it uses afterwards).`;
    } else if (unverified.problem === 'duplicate-import') {
      correction = `Your previous attempt for ${unverified.file} ADDS the line \`${unverified.duplicateLine}\`, but that line ALREADY EXISTS in the file's real content shown above. Do not add it again -- reuse the existing import/logger. If a module logger genuinely does not exist yet, add ONE line at the top of the file with the other imports, never inside a function.`;
    } else if (unverified.problem === 'wrong-block') {
      correction = `Your previous "find" string for ${unverified.file} matches the file -- but a DIFFERENT block than the one this candidate flagged. The flagged code is:\n\n${unverified.anchorSnippet}\n\nYour "find" must be a verbatim substring of THAT block (or the real file text immediately around it) -- not a similar-looking try/except/catch elsewhere in the file. Copy from the flagged block above.`;
    } else {
      correction = `Your previous attempt proposed this "find" string for ${unverified.file}, but it does not appear verbatim anywhere in that file's real content given above:\n\n${unverified.find}\n\nLook again at the REAL file content above and either copy an EXACT substring that is actually there, or -- if nothing in the real file content genuinely matches what this candidate describes -- output the empty string instead of guessing.`;
    }
    // 2026-09-10, brain-dump bd-1788748625403 ("before spending a second implement
    // attempt on an observability_fix requeue, feed the prior rejection reason"): this
    // correction text was built for ONE inline retry here and then discarded -- if this
    // candidate still gets rejected later (critique/review) and reject-retry-check.js
    // redrafts it from scratch, the fresh attempt had no memory of this exact mistake and
    // could easily reproduce it. Pushing it onto task.priorRejectionFeedback lets
    // priorRejectionBlock() (prompts.js/lib/prompt-blocks.js) fold it into the next
    // attempt's prompt as a hard constraint, same as every other rejection reason already
    // does -- no signature changes, just one more caller of the existing mechanism.
    task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
    task.priorRejectionFeedback.push(correction);
    const retryPrompt = `${implPrompt}\n\n${correction}`;
    const retryResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt: retryPrompt, think: profileSupportsThink && !implNoThink, temperature: RETRY_TEMPERATURE, numPredict: implNumPredict, numCtx: implNumCtx, allowEmpty: allowEmptyImplement, source: task.source, taskId: task.id, stage: 'implement-retry', isDraft: true }), 'implement-retry');
    if (!retryResult.degenerate) {
      task.implementResponse = retryResult.response;
      canonicalizeImplementFinds(task);
    }
    const note = `retried once (${unverified.problem})`;
    recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note, promptVariant: 'strict-cite' });
    appendHistoryEvent(task, 'implement-done', `${implResult.attempts} attempt(s), ${task.implementResponse.length} chars (${note})`);
  } else {
    recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts });
    appendHistoryEvent(task, 'implement-done', `${implResult.attempts} attempt(s), ${task.implementResponse.length} chars`);
  }
  if (!task.nonCompliantImplementRetried && !isImplementOutputCompliant(task, task.implementResponse)) {
    task.nonCompliantImplementRetried = true;
    console.warn(`[local-draft] non-compliant implement output (missing JSON and missing FALSE POSITIVE token) -- retrying once, task=${task.id}, source=${task.source}`);
    const retryResult = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt: implPrompt, think: profileSupportsThink && !implNoThink, temperature: RETRY_TEMPERATURE, numPredict: implNumPredict, numCtx: implNumCtx, allowEmpty: allowEmptyImplement, source: task.source, taskId: task.id, stage: 'implement-retry', isDraft: true }), 'implement-retry');
    if (!retryResult.degenerate) {
      task.implementResponse = retryResult.response;
      canonicalizeImplementFinds(task);
    }
    appendHistoryEvent(task, 'implement-retry', 'non-compliant output (missing JSON and missing FALSE POSITIVE token) -- retried once before critique');
  }
  return { done: false };
}

// Makes the one real implement-pass model call and records it. Picks the backend --
// normally the task's resolved local/Claude call, but an A/B candidate from
// LOCAL_AB_MODELS overrides that -- runs it under the lock when it's local, records the
// call into model-stats.db, and stamps task.abCallId / task.draftModel. Returns the raw
// call result (which may carry `degenerate`); the caller owns what to do with it.
// The implement pass: the deterministic zero-hit skip, the token-budgeted implement call
// (with optional A/B model override), model-stats recording, degenerate-output blocking,
// and candidate-fulfillment post-processing. Mutates task (implementResponse, abCallId,
// draftModel, ...) and emits its own history events. Returns { done: true, result } when
// a terminal outcome was reached (deterministic empty, degenerate block, or a candidate
// split), else { done: false } so draftTask continues to critique + revision.
const NO_REAL_FILE_STUB_RE = /^\s*no real file to adapt\.?\s*$/i;

async function runImplementPass(task, ctx, { recordModelCall, attempt }) {
  const { maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink } = ctx;

  // 2026-08-23, Grimmethy: "Investigate: arch_review/arch_import drafts hedge instead
  // of grounding in real source" -- confirmed live: even with archImportImplementPrompt's
  // explicit "if the searches found nothing... output the empty string" instruction,
  // the model frequently fabricated a plausible-looking candidate anyway (invented
  // file paths, classes, APIs) rather than reliably following it -- caught by fact-
  // check/review every time (so nothing wrong ever shipped), but burning a real call
  // and a full review cycle on a draft that was doomed from the moment harness search
  // came back empty. Skipping the implement call entirely on a genuine zero-hit
  // search removes the temptation altogether -- deterministic, not a prompt tweak the
  // model can still ignore. The source opts in via `skipImplementWhenNoHarnessHits` on
  // its registration (ADR-0022 Stage A4) and is also an emptyApproval source, so this
  // empty implementResponse auto-approves with zero further local-model spend -- the
  // exact outcome a compliant model would have produced anyway.
  const skipImplementOnNoHits = getRegisteredSource(resolveSourceName(task))?.skipImplementWhenNoHarnessHits;
  if (skipImplementOnNoHits && Array.isArray(task.promptContext.harnessHits) && task.promptContext.harnessHits.length === 0) {
    task.implementResponse = '';
    recordImplement(attempt, { note: 'deterministic empty (harness search found zero real matches)' });
    appendHistoryEvent(task, 'implement-done', 'deterministic empty (harness search found zero real matches -- implement call skipped, not left to the model to follow the empty-string instruction)');
    concludeDraft(task);
    return { done: true, result: { succeeded: true, blocked: false } };
  }

  const implPrompt = buildImplementPrompt(task, task.planResponse);
  const budget = computeImplementBudget(task, implPrompt);
  const { hasFixedLiterals, implNoThink, implNumPredict, implNumCtx, allowEmptyImplement } = budget;

  // Bookend to 'implement-done' below -- same -started/-done pairing plan/critique/review
  // have. A single implement call can legitimately run close to its timeout; with the
  // persist hook this makes a draft killed mid-call show 'implement-started' rather than
  // ending at 'plan-done'.
  appendHistoryEvent(task, 'implement-started', hasFixedLiterals ? 'fixed-literals implement pass' : 'implement pass');
  const implCallStartMs = Date.now();
  let implResult = await callImplementModel(task, ctx, { recordModelCall, implPrompt, budget });
  let implLatencyMs = Date.now() - implCallStartMs;

  if (implResult.degenerate) {
    const blockedReason = `Implement pass degenerate: ${implResult.degenerate}`;
    recordImplement(attempt, { degenerate: implResult.degenerate, attempts: implResult.attempts });
    appendHistoryEvent(task, 'blocked', blockedReason);
    // 2026-09-21: this used to carry NO blockedStage -- invisible to reject-retry-check.js's entry gate, so the task sat in queue/blocked/ forever with zero automated retry
    // (function-length-fix-ac-34 was stuck a day on "Implement pass degenerate: empty"). Same shape the plan-pass degenerate block had until 2026-09-17; see
    // reject-retry-check.js's isImplementDegenerateBlock. 'implement' is deliberately none of 'review'/'apply'/'pre-critique'/'pre-implement'/'draft'/'plan'.
    return { done: true, result: { succeeded: true, blocked: true, blockedReason, blockedStage: 'implement' } };
  }
  task.implementResponse = implResult.response;

  // evalTok/latency cap routing (2026-09-08, brain-dump bd-1788725054994 "cap the
  // implement-pass token/latency budget per draft and route oversized drafts to
  // strict-cite retry"): computeImplementBudget's evalTokCap/latencyMsCap (added
  // 2026-09-10) sat inert until now -- nothing ever read them, and prompts.js's
  // strictCiteConstraintBlock (added alongside them) was never invoked either. A draft
  // that blows well past the normal generation length or latency for an implement pass
  // is usually not a legitimately large but correct change -- it is the model
  // re-deriving or hedging on context it was already given. One bounded retry with the
  // strict-cite prompt variant reins it back in without burning a second full free-form
  // pass. Capped at exactly one retry -- oversizedImplementRetried guards against
  // retrying the retry, so a second oversized result is left as-is and flows through the
  // normal postImplementCheck/candidate-fulfillment/review path below unchanged.
  const isOversized = (Number(implResult.eval_count) || 0) > budget.evalTokCap
    || implLatencyMs > budget.latencyMsCap;
  if (isOversized && !task.oversizedImplementRetried) {
    task.oversizedImplementRetried = true;
    const strictPrompt = buildImplementPrompt(task, task.planResponse, { strictCite: true });
    const retryStartMs = Date.now();
    const retryResult = await callImplementModel(task, ctx, { recordModelCall, implPrompt: strictPrompt, budget });
    const retryLatencyMs = Date.now() - retryStartMs;
    appendHistoryEvent(
      task,
      'implement-oversized',
      `evalTok=${implResult.eval_count || 0} latencyMs=${implLatencyMs} (caps ${budget.evalTokCap}/${budget.latencyMsCap}ms) -- retried once with strict-cite, ${retryResult.degenerate ? `retry degenerate (${retryResult.degenerate}), keeping original` : `retry evalTok=${retryResult.eval_count || 0} latencyMs=${retryLatencyMs}`}`,
    );
    if (!retryResult.degenerate) {
      implResult = retryResult;
      implLatencyMs = retryLatencyMs;
      task.implementResponse = retryResult.response;
    }
  }

  // Terminal no-op stub: archImportImplementPrompt tells the model to answer exactly "no real file to adapt" when no file in the
  // harness Real matches list fits (the old "output the empty string" instruction was routinely ignored in favour of an invented
  // file). Resolve it like the zero-hit skip above -- implementResponse '' so the emptyApproval source auto-approves -- before
  // post-implement checks, critique or requeue can treat a compliant answer as a fabrication. Only sources that opt in via
  // skipImplementWhenNoHarnessHits (arch_import) get this; any other response text is left untouched.
  if (skipImplementOnNoHits && NO_REAL_FILE_STUB_RE.test(String(task.implementResponse || ''))) {
    task.implementResponse = '';
    recordImplement(attempt, { note: 'model answered the "no real file to adapt" stub' });
    appendHistoryEvent(task, 'implement-done', 'model answered "no real file to adapt" -- terminal no-op, empty implementResponse, no critique or requeue');
    concludeDraft(task);
    return { done: true, result: { succeeded: true, blocked: false } };
  }

  // A source can register a `postImplementCheck(task, implementResponse, {call,
  // maybeLockedOn})` -- generic, source-agnostic hook, same convention as premiseCheck
  // above but for the implement pass's OWN output rather than a candidate-fulfillment
  // split decision. Catches a draft that hallucinates a detail contradicting its own real
  // grounding BEFORE it burns a full local review vote round on something already doomed
  // to be rejected for exactly that reason (function-length-grounding-check.js in the
  // hygiene plugin, 2026-09-05: 8 of 9 blocked function_length_review tasks shared this
  // exact shape -- "proposes extracting X, but the grounding source shows Y"). Routes an
  // ungrounded verdict into the SAME blockedStage:'review' path a real review rejection
  // takes -- reject-retry-check.js's existing, already-proven redraft/priorRejectionFeedback/
  // exhaustion machinery handles everything from here, unchanged; this hook only decides
  // WHETHER a rejection happens; never invents a new one.
  //
  // 2026-09-06: also accepts verdict:'invalid-premise' (src/candidate-premise-check.js,
  // wired onto pipeline_forensics_fix -- AC-16/AC-18 drafted a real, well-implemented
  // guard against a prerequisite that was never actually built) -- a DISTINCT blockedReason
  // prefix from 'ungrounded' (matching the wording finalizeCandidateFulfillment's own
  // split-gated premiseCheck already uses) so blocked-task-classifiers.js can tell "the
  // draft fabricated something" (model-side, worth a feedback-driven retry) apart from
  // "the CANDIDATE itself rests on a false premise" (retrying redrafts against the exact
  // same false premise every time -- structurally futile, not stochastically unlucky).
  const postImplementEntry = getRegisteredSource(resolveSourceName(task));
  // Write-time size gate (ADR-0023 S1): a directToMain candidate write-up over the fulfillment limit would be appended and then skipped
  // forever, so it is bounced here with its measured size. Unlike the grounding gate below, this does NOT set reviewInconclusive: the
  // violation is deterministic, so it goes through the normal reject-retry loop (feedback injected, MAX_LOCAL_REJECT_RETRIES, then
  // needs-clarification). A throwing gate is advisory and never blocks a draft.
  let sizeGate = null;
  try {
    sizeGate = require('./candidate-size-gate.js').checkCandidateSize(task, task.implementResponse, { entry: postImplementEntry });
  } catch (e) {
    sizeGate = null;
  }
  if (sizeGate && sizeGate.verdict === 'oversized') {
    const blockedReason = `Oversized candidate: ${String(sizeGate.reason || '(no detail)')}`.slice(0, 500);
    recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: blockedReason });
    appendHistoryEvent(task, 'blocked', blockedReason);
    task.blockedStage = 'review';
    task.blockedReason = blockedReason;
    task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
    task.priorRejectionFeedback.push(blockedReason);
    return { done: true, result: { succeeded: true, blocked: true, blockedReason } };
  }
  // Deterministic decompose structure gate (src/decompose-structure-check.js, no LLM call): a RESOLUTION: decompose draft without a valid
  // JSON array of {title, rawText} sub-tasks is bounced here, before any review vote is spent on it. Deterministic defect, so like the size
  // gate it goes through the normal reject-retry loop (no reviewInconclusive). A throwing gate is advisory and never blocks a draft.
  let decomposeGate = null;
  try {
    decomposeGate = require('./decompose-structure-check.js').runDecomposeStructureCheck(task, task.implementResponse, { coverageByCaller: true });   // coverage is judged below, after one re-ask
  } catch (e) {
    decomposeGate = null;
  }
  if (decomposeGate && Array.isArray(decomposeGate.advisories)) {
    for (const note of decomposeGate.advisories) appendHistoryEvent(task, 'advisory', String(note).slice(0, 500));   // report mode of the piece contract check: noted, never blocking
  }
  if (decomposeGate && decomposeGate.verdict === 'blocked') {
    const blockedReason = String(decomposeGate.reason || '(no detail)').slice(0, 500);
    recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: blockedReason });
    appendHistoryEvent(task, 'blocked', blockedReason);
    task.blockedStage = 'review';
    task.blockedReason = blockedReason;
    task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
    task.priorRejectionFeedback.push(blockedReason);
    return { done: true, result: { succeeded: true, blocked: true, blockedReason } };
  }
  // Decomposition coverage (chain step 2): checkDecompositionCoverage (src/decompose-structure-check.js) runs at this gate on every draft that parses
  // as a sub-task array. A miss re-asks the model ONCE through the same local call path the implement retries use, naming the uncovered items.
  // The re-ask is inline with no loop, so it adds no counter and no flag. If the re-ask still misses it is blocked below, and the existing
  // reject-retry loop (localRejectCount against MAX_LOCAL_REJECT_RETRIES) decides any further attempt. A throwing checker is advisory.
  // Contract names on the split path (applyContractNames in src/decompose-structure-check.js): a name the SHARED CONTRACT gives to a step is added to that
  // step's text, so a later step does not block on it. A name with no step is recorded as a finding and added to no step. A throwing helper leaves the draft as it was.
  try {
    const named = require('./decompose-structure-check.js').applyContractNames(task, task.implementResponse);
    if (named) {
      if (named.implementResponse !== task.implementResponse) task.implementResponse = named.implementResponse;
      for (const f of named.findings) appendHistoryEvent(task, 'advisory', `contract name ${f.name}: ${f.reason} (not added to any step)`.slice(0, 500));
    }
  } catch (e) {
    if (isForgePause(e)) throw e;
  }
  let coverageMiss = null;
  try {
    const checker = require('./decompose-structure-check.js');
    const pieces = checker.parseSubTaskArray(task.implementResponse);
    if (Array.isArray(pieces)) {
      const taskText = (task.promptContext && task.promptContext.rawText) || task.rawText || '';
      coverageMiss = checker.checkDecompositionCoverage(taskText, pieces);
      if (coverageMiss && coverageMiss.verdict === 'blocked') {
        const correction = `Your previous answer did not cover every numbered item of the task. ${coverageMiss.reason} Rewrite the sub-task array so that every numbered item is named by at least one piece's covers array.`;
        task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
        task.priorRejectionFeedback.push(correction);
        const retryResult = await ctx.maybeLocked(ctx.resolvedCallIsLocal, () => ctx.resolvedLocalCall({ prompt: `${implPrompt}\n\n${correction}`, think: ctx.profileSupportsThink && !implNoThink, temperature: RETRY_TEMPERATURE, numPredict: implNumPredict, numCtx: implNumCtx, allowEmpty: allowEmptyImplement, source: task.source, taskId: task.id, stage: 'implement-retry', isDraft: true }), 'implement-retry');
        if (!retryResult.degenerate) task.implementResponse = retryResult.response;
        appendHistoryEvent(task, 'implement-retry', `coverage miss -- retried once naming the uncovered item${retryResult.degenerate ? ' (retry degenerate, original answer kept)' : ''}`);
        const retryPieces = checker.parseSubTaskArray(task.implementResponse);
        // The new answer does not go through the structure check again: a missing or unusable list keeps the block, it never counts as covered.
        const unusable = Array.isArray(retryPieces) ? checker.invalidElementProblem(retryPieces) : 'no JSON array was found';
        coverageMiss = unusable
          ? { verdict: 'blocked', reason: `Decomposition re-ask gave no usable list (${unusable}). ${coverageMiss.reason}` }
          : checker.checkDecompositionCoverage(taskText, retryPieces);
      }
    }
  } catch (e) {
    if (isForgePause(e)) throw e;   // the Forge family holds the GPU: pause the whole draft, never degrade to advisory
    coverageMiss = null;
  }
  if (coverageMiss && coverageMiss.verdict === 'blocked') {
    const blockedReason = String(coverageMiss.reason || '(no detail)').slice(0, 500);
    recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: blockedReason });
    appendHistoryEvent(task, 'blocked', blockedReason);
    task.blockedStage = 'review';
    task.blockedReason = blockedReason;
    task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
    task.priorRejectionFeedback.push(blockedReason);
    return { done: true, result: { succeeded: true, blocked: true, blockedReason } };
  }
  if (postImplementEntry && typeof postImplementEntry.postImplementCheck === 'function') {
    let grounding;
    try {
      grounding = await postImplementEntry.postImplementCheck(task, task.implementResponse, { call: resolvedLocalCall, maybeLockedOn: ctx.maybeLockedOn });
    } catch (e) {
      if (isForgePause(e)) throw e;   // the Forge family holds the GPU: pause the whole draft (it resumes later) -- never degrade to 'skipped'
      grounding = null; // advisory -- a throwing check must never block a real draft
    }
    if (grounding && (grounding.verdict === 'ungrounded' || grounding.verdict === 'invalid-premise')) {
      const prefix = grounding.verdict === 'invalid-premise' ? 'Invalid premise' : 'Ungrounded draft';
      const blockedReason = `${prefix}: ${String(grounding.reason || '(no detail)')}`.slice(0, 500);
      recordImplement(attempt, { text: task.implementResponse, attempts: implResult.attempts, note: blockedReason });
      appendHistoryEvent(task, 'blocked', blockedReason);
      task.blockedStage = 'review';
      task.blockedReason = blockedReason;
      // Stochastic harness gate, not a genuine reviewer rejection -- reject-retry-check.js's
      // isReviewRejection() currently keys only on blockedStage:'review', which silently
      // conflates a re-roll-worthy gate flake with a real REJECT verdict. This structured
      // flag lets downstream consumers (retry, drain, self-audit) tell them apart without
      // depending on blockedStage alone. Never set at a genuine review-time rejection site
      // (see src/review-task.js's own blockedStage:'review' assignments, which do not set
      // this) -- only here and postImplementCheck's sibling gate in implement-critique.js.
      task.reviewInconclusive = true;
      task.priorRejectionFeedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
      task.priorRejectionFeedback.push(blockedReason);
      return { done: true, result: { succeeded: true, blocked: true, blockedReason } };
    }
    // An 'ok' verdict may still carry `warnings`: things the check could not verify but that
    // are not proof of a defect (e.g. a symbol not found by literal grep in the cited files).
    // Kept on the task for review-task.js's buildVerdictPrompt so the votes can weigh them,
    // instead of blocking a draft on a heuristic. Reset every pass so a redraft never
    // inherits a stale warning.
    delete task.groundingWarnings;
    if (grounding && grounding.verdict === 'ok' && Array.isArray(grounding.warnings) && grounding.warnings.length) {
      task.groundingWarnings = grounding.warnings.slice(0, 10).map((w) => String(w).slice(0, 300));
      appendHistoryEvent(task, 'grounding-warning', task.groundingWarnings.join('; ').slice(0, 300));
    }
  }

  // Deterministic find-verification retry (see findUnverifiedEdit's own header) --
  // ONLY for the five candidate-fulfillment sources, which are the only ones with
  // fetchedFiles to verify against. Bounded to a single retry, same "one real second
  // chance, then let the existing downstream gates catch it" shape as the adhoc
  // turn-budget retry -- a find string that's still wrong on a second, explicitly-
  // warned attempt is a genuine mismatch (stale/truncated fetched content, a
  // candidate whose Problem no longer matches current code, etc.), not something a
  // third guess would likely fix either.
  if (isCandidateFulfillmentSource(task.source)) {
    return await finalizeCandidateFulfillment(task, ctx, {
      implResult, implPrompt, hasFixedLiterals, implNoThink, implNumPredict, implNumCtx, allowEmptyImplement, attempt,
    });
  }
  recordImplement(attempt, {
    text: task.implementResponse,
    attempts: implResult.attempts,
    ...(task.oversizedImplementRetried ? { promptVariant: 'oversized-strict-cite' } : {}),
  });
  appendHistoryEvent(task, 'implement-done', `${implResult.attempts} attempt(s), ${task.implementResponse.length} chars`);
  if (!task.nonCompliantImplementRetried && !isImplementOutputCompliant(task, task.implementResponse)) {
    task.nonCompliantImplementRetried = true;
    console.warn(`[local-draft] non-compliant implement output (missing JSON and missing FALSE POSITIVE token) -- retrying once, task=${task.id}, source=${task.source}`);
    const retryResult = await callImplementModel(task, ctx, { recordModelCall, implPrompt, budget });
    if (!retryResult.degenerate) {
      task.implementResponse = retryResult.response;
      canonicalizeImplementFinds(task);
    }
    appendHistoryEvent(task, 'implement-retry', 'non-compliant output (missing JSON and missing FALSE POSITIVE token) -- retried once before critique');
  }
  return { done: false };
}

// HUB0060 part 1/5 -- the profile-resolution + spread-before call-wrapping decision, as
// an isolated, table-testable unit: given a task and an optional injected localCall,
// returns { resolvedLocalCall, profileOverrides } where profileOverrides is
// { model, numCtx, numPredict } (or null when the task's source declares no modelProfile)
// and resolvedLocalCall is the injected localCall unchanged when one was passed, else the
// spread-before closure (opts) => baseLocalCall({ ...profileOverrides, ...opts }). This is
// a thin DELEGATE to lib/draft-context.js's resolveDraftContext -- the single place that
// actually owns this logic (it bundles the same decision plus the side-findings/lock
// context the draft passes need) -- so there is exactly one implementation of the
// profile/spread rule. draftTask's own call path keeps using resolveDraftContext directly
// (runDraftPasses above); nothing here changes production behavior.
function resolveCallOpts(task, localCall = null) {
  const { resolvedLocalCall, profileOverrides } = resolveDraftContext(task, { localCall, withLockFn: defaultWithLock });
  return { resolvedLocalCall, profileOverrides };
}

/**
 * The actual draft logic, independent of the CLI/stdout wrapper below -- exported so tests
 * can call it directly with a fake localCall.
 * @param {object} task - The parsed task record (mutated in place with pass results).
 * @param {object} [deps]
 * @param {function} [deps.localCall] - Defaults to model-provider.js's per-task-source
 *   pick (local-client.js's call() unless task.source is listed in
 *   AGENT_MANAGER_CLAUDE_SOURCES, in which case claude-client.js's call()).
 * @param {function} [deps.withLockFn] - Defaults to single-flight-lock.js's real withLock.
 *   Tests can inject a no-op ((dir, fn) => fn()) to skip touching a real lockfile.
 * @returns {Promise<{succeeded: boolean, blocked?: boolean, blockedReason?: string, blockedStage?: string, needsClarification?: boolean, reason?: string}>}
 */
// 2026-09 (HUB0016 2/2): pre-dispatch gate (HUB0030's await-in-loop detector, keyed in
// src/deterministic-recheck-registry.js's registerPreDispatchGate/getPreDispatchGate)
// consulted BEFORE draftTask() enters the plan/implement cycle. The payload names the
// flagged rule id and the flagged code (promptContext.ruleId/flaggedCode, with the
// producer-side alias fields and a finding.* fallback); when a registered gate decides
// the rule with verdict 'archive' the whole multi-agent cycle is skipped (zero model
// calls) and the task is recorded archived with the detector's own reason. Any miss --
// no rule id, unregistered rule, empty code, a detector throw, or an 'investigate'
// verdict -- falls through to the normal path, completely unchanged. No
// task-source-registry read/write happens here, so a source not in task-sources.js's
// base set (performance_review is one) cannot crash this path with "Cannot update
// unregistered task source" -- the exact failure the prior attempt hit.
function tryPreDispatchGate(task) {
  try {
    const pc = (task && typeof task.promptContext === 'object' && task.promptContext) || {};
    const finding = (pc && typeof pc.finding === 'object' && pc.finding)
      || (task && typeof task.finding === 'object' && task.finding)
      || {};
    const ruleId = pc.ruleId || pc.rule || pc.originalRule || finding.ruleId || finding.rule;
    if (typeof ruleId !== 'string' || !ruleId) return null;
    const flaggedCode = pc.flaggedCode || pc.code || pc.ruleCode || pc.snippet
      || finding.flaggedCode || finding.code || finding.snippet;
    if (typeof flaggedCode !== 'string' || !flaggedCode) return null;
    let detector;
    try {
      detector = getPreDispatchGate(ruleId);
    } catch {
      return null; // a malformed lookup must never crash the draft
    }
    if (typeof detector !== 'function') return null; // unregistered rule -- normal path
    const gateResult = detector(flaggedCode);
    if (gateResult && gateResult.verdict === 'archive') {
      return { ruleId, status: 'archived', reason: gateResult.reason || 'pre-dispatch gate verdict' };
    }
    // Serial-intent check (brain dump #1661). The detector said 'investigate', so a model would normally spend a full plan -> implement -> critique -> review cycle
    // on it; but 218 of the 253 findings for this rule ended 'dismissed', mostly because the serial order is REQUIRED (a retry or poll loop, a pagination cursor, an
    // early exit on the result, a comment saying so). detectSerialIntent reads that evidence from the snippet. Mode (AGENT_MANAGER_SEQ_AWAIT_INTENT_GATE):
    //   'shadow' (default) -- record what it WOULD archive as a history event and carry on drafting, so its decisions can be audited before it is trusted;
    //   'on'               -- archive, with the signals in the reason (draftTask writes the audit line and task.preDispatchGate);
    //   'off'              -- skip the check.
    if (ruleId === SEQUENTIAL_AWAIT_RULE_ID && gateResult && gateResult.verdict === 'investigate') {
      const mode = seqAwaitIntentMode();
      if (mode !== 'off') {
        const intent = detectSerialIntent(flaggedCode);
        if (intent.intentional) {
          const why = intent.signals.join(', ');
          if (mode === 'on') return { ruleId, status: 'archived', reason: `the await in this loop is serial by design (${why})` };
          appendHistoryEvent(task, 'pre-dispatch-gate-shadow', `rule "${ruleId}" would be archived: the await in this loop is serial by design (${why}) -- shadow mode, drafting continues`);
        }
      }
    }
  } catch {
    return null; // any detector error means "fall through to the normal path", never a crash
  }
  return null;
}

const SEQUENTIAL_AWAIT_RULE_ID = 'sequential-await-in-loop';
function seqAwaitIntentMode() {
  const v = String(process.env.AGENT_MANAGER_SEQ_AWAIT_INTENT_GATE || '').trim().toLowerCase();
  if (v === 'on') return 'on';
  if (v === 'off' || v === 'false') return 'off';
  return 'shadow';
}

// selectDraftStrategy -- HUB0060 · 2/5 (function-length-fix-ac-4): the multi-way
// backend selection that currently sits inline in runDraftPasses, extracted as an
// isolated, table-testable unit. Pure with respect to the task: it reads only
// task.domain/task.source (via resolveSourceName) and the task's research-domain
// marker (isResearchDomainTask), picks one of the three backends that ACTUALLY exist
// in this codebase (draftResearchBranch / draftAdhocBranch / runImplementPass), and
// assembles the per-pass parameter object exactly as the inline code does -- no
// call is executed here, so unit tests can drive it with fixture tasks and zero
// mocks. (The task description's draftAdhocImplement / draftAdhocViaHarnessSearch /
// retryState do not exist in this checkout -- draftAdhocImplement was deleted
// 2026-09 (see local-agentic-write-draft.js's header), and retry-state lives on the
// task itself (task.localRejectCount, ...), not as a separate flag.)
//
// pass-through context: the values runDraftPasses computes per-run (the lock wrapper,
// the resolved call, the attempt record) are injected here the same way the backend
// fns are, so this stays a pure function of (task, injectedFns) -- defaults of null
// keep a bare selectDraftStrategy(task) call (e.g. a fixture test) valid.
// Returns { draftFn, passParams }; the caller spreads passParams into draftFn(task, ...).
function selectDraftStrategy(task, injectedFns = {}) {
  const {
    recordModelCall = defaultRecordModelCall,
    draftResearchImplementFn = draftResearchImplement,
    draftAdhocViaLocalAgenticWriteFn = draftAdhocViaLocalAgenticWrite,
    attempt,
    maybeLocked = null,
    resolvedLocalCall = null,
    resolvedCallIsLocal = null,
    profileSupportsThink = null,
  } = injectedFns;

  const sourceName = resolveSourceName(task);

  // research_task implements via a real agentic Claude (WebSearch/WebFetch) call -- see
  // draftResearchBranch(). A Research:-titled task routes here no matter what
  // domain/source it arrived with (isResearchDomainTask), same gate the inline code uses.
  if (task.domain === 'research' || isResearchDomainTask(task)) {
    return {
      draftFn: draftResearchBranch,
      passParams: { recordModelCall, draftResearchImplementFn, attempt },
    };
  }

  // adhoc-shaped tasks implement via a single LOCAL write-agentic pass in an isolated
  // worktree instead of the blind JSON-diff pass -- see draftAdhocBranch().
  if (sourceName === 'adhoc') {
    return {
      draftFn: draftAdhocBranch,
      passParams: { maybeLocked, recordModelCall, attempt, resolvedLocalCall, resolvedCallIsLocal, draftAdhocViaLocalAgenticWriteFn },
    };
  }

  // default: the local JSON-diff plan/implement pass (runImplementPass's second inline
  // argument { recordModelCall, attempt } is folded into passParams here so the
  // strategy is ONE object).
  return {
    draftFn: runImplementPass,
    passParams: { maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, recordModelCall, attempt },
  };
}

async function draftTask(task, deps = {}) {
  const held = parkIfHeldExactPatch(task); if (held) return held;
  // Already on the base? (src/already-exists-check.js; AGENT_MANAGER_CLOSE_EXISTING = off | dry-run | on, default dry-run). Before any pass or model call.
  let existingRepoRoot = null;
  try { existingRepoRoot = getConfig().repoRoot; } catch (_) { /* no repo configured: the check simply does not run */ }
  const existing = existingRepoRoot ? checkAlreadyExists(task, { repoRoot: existingRepoRoot, ...(deps.alreadyExists || {}) }) : null;
  if (existing) {
    appendHistoryEvent(task, 'already-exists', `${existing.mode === 'on' ? 'not drafted' : 'dry-run: would not draft'}: ${existing.reason}`);
    if (existing.mode === 'on') return { succeeded: true, blocked: true, blockedReason: existing.reason, blockedStage: 'plan' };
  }
  // A repair of a branch that is no longer on origin has nothing to repair: finish it here, before any model call.
  const goneBranch = existingRepoRoot ? repairTargetGone(task, existingRepoRoot) : null;
  if (goneBranch) {
    delete task.blockedStage;
    delete task.blockedReason;
    task.terminalDisposition = 'recorded';
    task.status = 'recorded';
    appendHistoryEvent(task, 'recorded', `repair target branch ${goneBranch} is no longer on origin (merged or removed); nothing to repair`);
    return { succeeded: true, recorded: true };
  }
  // Pre-dispatch gate: a deterministic 'archive' verdict ends the drafting here, before
  // beginDraftAttempt/resolveDraftContext ever touch the task-source registry. It is expressed as a model-free
  // FALSE POSITIVE draft (lib/gate-verdict.js) and concluded like any other draft, so the task goes to review and
  // the source's own apply() records the scanner suppression and the dismissed disposition. It used to return
  // {status:'archived'}, which nothing routed: the task reached review with an empty draft (39 stranded tasks).
  const gateHit = tryPreDispatchGate(task);
  if (gateHit) {
    delete task.blockedStage;
    delete task.blockedReason;
    task.preDispatchGate = { ruleId: gateHit.ruleId, verdict: 'archive', reason: gateHit.reason };
    appendHistoryEvent(task, 'pre-dispatch-gate', `rule "${gateHit.ruleId}" verdict 'archive' -- ${gateHit.reason}`);
    const draft = buildGateFalsePositiveDraft(gateHit, task);
    task.planResponse = draft.plan;
    task.lastGoodPlan = draft.plan;
    task.implementResponse = draft.implementResponse;
    task.critiqueOutcome = 'no-issues';
    appendHistoryEvent(task, 'plan-done', 'pre-dispatch gate verdict, no model call');
    appendHistoryEvent(task, 'implement-done', 'FALSE POSITIVE from the deterministic gate, no model call');
    appendHistoryEvent(task, 'critique-done', 'no-issues (deterministic verdict, nothing for a critique pass to add)');
    concludeDraft(task);
    return { succeeded: true, blocked: false, gateVerdict: 'false-positive', ruleId: gateHit.ruleId, reason: gateHit.reason };
  }
  // Script-handled source (src/script-handler-registry.js): the work is a script, not a diff. Run it, record its result on the task and finish as
  // 'recorded' (no model call, no draft attempt). A throw falls into the worker's normal draft-failure accounting.
  const scriptHandler = getScriptHandler(resolveSourceName(task));
  if (scriptHandler) {
    try {
      const res = (await scriptHandler(task, {})) || {};
      const outcome = String(res.outcome || 'done');
      const summary = String(res.summary || '');
      task.scriptResult = { outcome, summary, detail: res.detail === undefined ? null : res.detail, at: new Date().toISOString() };
      task.terminalDisposition = 'recorded';
      task.status = 'recorded';
      appendHistoryEvent(task, 'script-handler-done', `${outcome}: ${summary}`.slice(0, 200));
      appendHistoryEvent(task, 'recorded', 'script handler finished; no review needed');
      return { succeeded: true, recorded: true };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      appendHistoryEvent(task, 'script-handler-failed', message.slice(0, 200));
      return { succeeded: false, reason: `script handler failed: ${message}` };
    }
  }
  // One append-only record per draftTask() run (draft-attempt-record.js). runDraftPasses
  // threads `attempt` through every pass and records into it as output is produced;
  // finalizeDraftAttempt stamps the terminal verdict, pushes it onto task.draftAttempts,
  // and emits a 'draft-attempt' history event so main()'s persist hook flushes the record
  // to disk -- including on the succeeded:false path, where main()'s own terminal
  // writeTaskJson is skipped. Without this, a task that fails N times in a row keeps only
  // the LAST attempt's planResponse (overwritten every run) and none of the tier detail.
  const attempt = beginDraftAttempt(task);
  const result = await runDraftPasses(task, attempt, deps);
  // network_unavailable: the offline gate aborted the draft before it ran at all --
  // the task never got a real attempt, so requeue WITHOUT stamping task.draftAttempts
  // (a blocked network_unavailable task must not consume a draft-attempt slot).
  let missingDataRequest = false;
  if (!(result && result.blocked && result.blockedReason === 'network_unavailable')) {
    const gate = gateStoppedAttempt(task, attempt, result, existingRepoRoot);
    // Missing data source: ONE clarification request on the claimed task. The draft ends below with needsClarification, so no further tier attempt starts.
    if (gate && gate.signal === 'clarification-request' && gate.stop) {
      require('./chat-task-requeue.js').recordMissingDataBlocker(task, gate.stop);
      missingDataRequest = true;
    }
    finalizeDraftAttempt(task, attempt, result, { emitHistory: appendHistoryEvent });
    // Escalation: a timeout / degenerate / error on a lane with a bigger tier above it sends the retry up a tier (avoidLanes).
    try {
      const lanes = require('./lanes.js').getLanes();
      if (!(gate && !gate.escalate) && require('./capability-routing.js').escalationLane(attempt, lanes)) {
        const avoided = recordAvoidedLane(task, lanes.length, process.env, lanes);
        if (avoided) appendHistoryEvent(task, 'lane-escalated', `${attempt.reason || attempt.blockedReason || attempt.outcome} on ${avoided}; a larger lane gets the retry`);
      }
    } catch (_) { /* escalation is best-effort */ }
    // Capability ledger (docs/design-notes/capability-routing-and-benchmarking.md): one line per attempt, recording only.
    const repoRoot = process.env.AGENT_MANAGER_REPO_ROOT;
    if (repoRoot) {
      let sourceName = null;
      try { sourceName = resolveSourceName(task); } catch (_) { sourceName = task && task.source || null; }
      recordLedgerAttempt(process.env.AGENT_MANAGER_PIPELINE_DIR || repoRoot, attempt, { source: sourceName, taskId: task && task.id, throughput: require('./local-throughput.js').takeAttemptThroughput() });
    }
  }
  if (missingDataRequest) return { succeeded: true, blocked: false, needsClarification: true };
  return result;
}

// Escalation gate for one stopped attempt: stamps attempt.gate, logs one 'escalation-gate' record, returns the decision.
// escalate:false keeps the retry on its tier (a repeat of the same spec conflict on the same spec and HEAD, or a missing data source).
function gateStoppedAttempt(task, attempt, result, repoRoot) {
  if (!result || !(result.succeeded === false || result.blocked || result.needsClarification)) return null;
  try {
    const { classifyBlocker, attemptFingerprint } = require('./attempt-blocker');
    const stopText = [result.reason, result.blockedReason].filter(Boolean).join(' ');
    const { category, conflictingCriterion } = classifyBlocker(stopText, task.acceptanceCriteria);
    let head = null;
    try {
      head = require('child_process').execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
    } catch (_) { /* unread HEAD: counts as changed */ }
    const fingerprint = attemptFingerprint(String((task.promptContext && task.promptContext.rawText) || task.title || ''), head);
    const prior = (task.draftAttempts || []).filter((a) => a && a.gate);
    const lane = require('./lanes').getLanes().find((l) => l.id === attempt.lane);
    const decision = require('./escalation-gate').decideEscalation({
      currentFingerprint: fingerprint,
      lastFingerprint: prior.length ? prior[prior.length - 1].gate.fingerprint : null,
      blockerCategory: category,
      tier: lane ? lane.tier : undefined,
      clarificationAlreadyRequested: prior.some((a) => a.gate.category === 'missing-data-source'),
    });
    attempt.gate = decision.record;
    logPipelineEvent(process.env.AGENT_MANAGER_PIPELINE_DIR || repoRoot, 'escalation-gate', {
      taskId: task.id, attemptNo: attempt.attemptNo, ...decision.record,
      message: require('./failure-signature').blockerMessage(category, conflictingCriterion),
    });
    decision.stop = { category, conflictingCriterion, specText: String((task.promptContext && task.promptContext.rawText) || task.title || ''), repoHead: head };
    return decision;
  } catch (_) { return null; /* best-effort: without a decision the retry escalates as before */ }
}

async function runDraftPasses(task, attempt, {
  localCall = null, projectSearchFetch = runSearches, recordModelCall = defaultRecordModelCall,
  draftAdhocViaLocalAgenticWriteFn = draftAdhocViaLocalAgenticWrite,
  draftResearchImplementFn = draftResearchImplement, withLockFn = defaultWithLock,
  runOrientPassFn = runOrientPass, orientReuseFn, runPlanCritiqueFn = runPlanCritique,
} = {}) {
  const { resolvedLocalCall, profileSupportsThink, resolvedCallIsLocal, maybeLocked, maybeLockedOn } =
    resolveDraftContext(task, { localCall, withLockFn });

  try {
    appendHistoryEvent(task, 'draft-started', task.localRejectCount ? `retry ${task.localRejectCount}` : undefined);

    // A requeue (reject-retry-check.js) deliberately leaves the PRIOR attempt's blockedStage/blockedReason on the record -- its
    // reason was already captured into priorRejectionFeedback, and the stamps stay for history. But this run's own gates (the
    // postImplementCheck disposition, the grounding gate inside critique, ...) signal a block by stamping task.blockedStage during
    // the run, and the post-critique `if (task.blockedStage)` cannot tell a stale stamp from a fresh one. So a retry whose plan,
    // implement and critique ALL succeeded came back "blocked" with the first attempt's reason (change-review-8c6fe80: attempts 2
    // and 3 both produced a clean draft and were recorded as 'Plan pass degenerate: truncated'; both retries burned, task escalated
    // to a human). Start every attempt with a clean slate; a block in THIS run stamps them again, and main() persists the result.
    delete task.blockedStage;
    delete task.blockedReason;
    // Same for a previous attempt's split: a redraft that produces a normal diff must not carry the old proposals into apply
    // (writeArtifact keys on task.candidateSplitProposals first, so stale ones would file/queue a split instead of the fix).
    delete task.candidateSplitProposals;
    delete task.candidateSplitRoute;

    // Fail-fast Ollama pre-flight (src/ollama-health.js): if this draft is about to
    // hit a REAL local Ollama endpoint (no injected localCall -- unit tests pass fakes,
    // so localCall===null means the default model-provider.js pick) and it resolves to
    // a local call, probe the endpoint now. A rejection throws and falls into this
    // function's existing catch below ({ succeeded: false, reason }) -- a one-line
    // diagnostic in ~5s instead of stalling on the first generate call's 4-minute
    // socket timeout with the identical, less actionable symptom.
    if (localCall === null && resolvedCallIsLocal) {
      // sub-task-2 normative URL spec (src/ollama-health.js): URL MUST stay env-var-first process.env.OLLAMA_URL ||
      // 'http://localhost:11434' -- do NOT replace with a bare 'http://localhost:11434' literal (P40 lane src/dead-process-check.js and TokenFold scripts/launch.sh both set OLLAMA_URL).
      await checkOllamaReachable(process.env.OLLAMA_URL || 'http://localhost:11434');
    }

    // Re-ground a candidate-fulfillment task against CURRENT file content before any
    // prompt is built (see refreshCandidateFetchedFiles) -- a sibling AC on the same file
    // may have merged since the frozen fetchedFiles snapshot was taken.
    if (isCandidateFulfillmentSource(resolveSourceName(task))) {
      refreshCandidateFetchedFiles(task);
    }

    // Deterministic staleness-recheck short-circuit -- see runStalenessFastpath().
    if (task.source === 'staleness_audit') {
      const fastpathResult = runStalenessFastpath(task, attempt);
      if (fastpathResult) return fastpathResult;
      // else: not a rule this file knows how to re-run deterministically (adhoc,
      // project_search, arch_review, an unrecognized rule, ...) -- fall through to the
      // existing harness-grounded local-model path below, completely unchanged.
    }

    // Deterministic ui-visibility re-audit short-circuit -- see runUiVisibilityFastpath().
    if (task.source === 'ui_visibility_audit') {
      const uiFastpathResult = runUiVisibilityFastpath(task, attempt);
      if (uiFastpathResult) return uiFastpathResult;
      // else: inconclusive (no parseable candidate paths, app.py not re-auditable, or a
      // named route is STILL unreferenced) -- fall through to the existing
      // harness-grounded local-model path below, completely unchanged.
    }

    // Deterministic script-extract move short-circuit -- see
    // tryDeterministicScriptExtractEdit()'s own header for the full incident.
    const scriptExtractResult = tryDeterministicScriptExtractEdit(task, attempt);
    if (scriptExtractResult) return scriptExtractResult;

    // Deterministic ONE-PASS decompose (a whole fully-mechanical HTML file-decompose in a
    // single task, no stacked hub) -- see tryDeterministicOnePassDecompose()'s header.
    const onePassResult = tryDeterministicOnePassDecompose(task, attempt);
    if (onePassResult) return onePassResult;

    // Same, for a plain CommonJS source (src/*.js) -- see
    // tryDeterministicNodeModuleDecompose()'s header.
    const nodeModuleResult = tryDeterministicNodeModuleDecompose(task, attempt);
    if (nodeModuleResult) return nodeModuleResult;

    // Same, for an all-flask-blueprint .py decompose -- see
    // tryDeterministicBlueprintDecompose()'s header.
    const blueprintResult = tryDeterministicBlueprintDecompose(task, attempt);
    if (blueprintResult) return blueprintResult;

    // Pre-drafted task escape hatch: an explicit task.preDrafted===true flag (set by a
    // human, or an orchestrating agent acting as architect) that already knows the exact
    // implementResponse -- skips plan+implement entirely, straight to critique. Matches
    // local-worker.ps1's isPreDrafted check EXACTLY (an explicit flag, requiring non-empty
    // implementResponse) -- NOT "does implementResponse happen to already have a value",
    // which was this file's original (wrong) heuristic. That wrong heuristic meant ANY
    // requeued/retried task (reject-retry-check.js moves blocked->pending without clearing
    // planResponse/implementResponse, by design -- priorRejectionFeedback is what's SUPPOSED
    // to inform the next attempt) hit this branch and skipped straight to critique on its
    // stale, ALREADY-REJECTED implementResponse from the prior attempt -- reject-retry-
    // requeue's entire purpose (a FRESH redraft) silently never happened. Confirmed live
    // 2026-08-14: every task in queue/drafting/ or queue/pending/ with localRejectCount>0
    // already had planResponse+implementResponse populated from its original (rejected)
    // attempt.
    const isPreDrafted = task.preDrafted === true && !!task.implementResponse;

    if (isPreDrafted) {
      if (!task.planResponse) {
        task.planResponse = 'Pre-drafted task: the exact implementResponse below was specified directly by the caller, not produced by a plan+implement pass.';
      }
      recordPlan(attempt, { text: task.planResponse, attempts: 0 });
      recordImplement(attempt, { text: task.implementResponse, note: 'pre-drafted (caller-supplied implementResponse)' });
    } else {
      // derived_recheck (derived-recheck-source.js, step 2 of 2): a finding recheck is one small local
      // question, not a plan/implement/review pass. handleRecheckTask logs the verdict; this record ends
      // as 'recorded' with the verdict in its history, and no branch is made.
      if (task.domain === 'derived_recheck') {
        const { execFileSync } = require('child_process');
        const { handleRecheckTask, defaultBranchReader } = require('./derived-recheck-source.js');
        const cfg = getConfig();
        const queueDir = path.join(cfg.pipelineDir, 'queue');
        const readFile = defaultBranchReader(process.env.AGENT_MANAGER_REPO_ROOT || cfg.repoRoot);
        const ask = async (prompt) => {
          const r = await maybeLocked(resolvedCallIsLocal, () => resolvedLocalCall({ prompt, think: false, temperature: 0, numPredict: 400, allowEmpty: false, source: task.source, taskId: task.id, stage: 'derived-recheck', isDraft: true }), 'derived-recheck');
          return typeof r === 'string' ? r : String((r && (r.text || r.response || r.content)) || '');
        };
        let out;
        try {
          out = await handleRecheckTask(task, { queueDir, readFile, ask });
        } catch (err) {
          out = { ok: false, reason: (err && err.message) || String(err) };
        }
        if (!out || !out.ok) {
          const reason = (out && out.reason) || 'derived recheck failed';
          appendHistoryEvent(task, 'blocked', reason);
          return { succeeded: true, blocked: true, blockedReason: reason, blockedStage: 'derived-recheck' };
        }
        appendHistoryEvent(task, 'derived-recheck', `${out.verdict || 'no verdict'} -> ${out.decision}: ${out.reason}`);
        task.terminalDisposition = 'recorded';
        task.status = 'recorded';
        appendHistoryEvent(task, 'recorded', 'derived recheck finished; no branch, no review');
        return { succeeded: true, recorded: true };
      }
      // research_task's plan pass grants Claude-only WebSearch/WebFetch. If research
      // can't run on Claude (not opted in / no token / paused) block BEFORE the plan
      // pass rather than run a webless plan that produces nothing usable.
      if (task.domain === 'research' || isResearchDomainTask(task)) {
        const claudeStatus = researchClaudeStatus(task);
        if (!claudeStatus.ok) {
          appendHistoryEvent(task, 'blocked', claudeStatus.reason);
          return { succeeded: true, blocked: true, blockedReason: claudeStatus.reason };
        }
      }

      // 2026-09: a Research:-titled task is a research task no matter what domain/source
      // it arrived with. Short-circuit HERE -- before runPlanPass (a plan-stage model
      // call) and before the adhoc branch below whose tier ladder would otherwise swallow
      // it -- so it always routes through draftResearchBranch (which internally re-checks
      // the same researchClaudeStatus gate, so an unopted/paused Claude still blocks
      // cleanly instead of wedging).
      if (isResearchDomainTask(task)) {
        return await draftResearchBranch(task, { recordModelCall, draftResearchImplementFn, attempt });
      }

      const planOutcome = await runPlanPass(task, {
        maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, projectSearchFetch, attempt, runOrientPassFn, orientReuseFn, recordModelCall,
      });
      if (planOutcome.needsClarification) return { succeeded: true, blocked: false, needsClarification: true };
      if (planOutcome.blocked) {
        // blockedStage must propagate here -- dropping it (the previous behavior) is
        // exactly what made a plan-pass-degenerate block invisible to reject-retry-
        // check.js's entry gate even after runPlanPass started setting blockedStage:'plan'.
        return { succeeded: true, blocked: true, blockedReason: planOutcome.blockedReason, blockedStage: planOutcome.blockedStage };
      }

      // Hard PRE-implementation guard (2026-09-17, needs-clarification bd-1788967312693,
      // "pre-implementation timing ambiguity" -- user-selected resolution): the pre-
      // critique guard further below only ever runs AFTER runImplementPass, so it saves
      // the critique/revision turn but still spends the full implement pass on a plan
      // that names a file that was never real. adhoc's own plan already declares its
      // edit targets in prose (plan-target-guard.js's planTargetGuard, reusing the same
      // extractDeclaredTargets primitive reject-retry-check.js's forbidden-path rescue
      // already trusts) -- checking those here, right after the plan pass, catches the
      // identical fabrication one stage earlier. Scoped to adhoc only: a generator-stage
      // source's plan legitimately proposes a not-yet-real or external-repo target (see
      // the pre-critique guard's own scoping comment further below for the full
      // reasoning) -- adhoc always targets THIS repo's own files.
      // A finished patch (lib/exact-patch.js) names its own files and applies to main, so other names in the text are not judged.
      if (resolveSourceName(task) === 'adhoc' && typeof task.planResponse === 'string' && task.planResponse && !exactPatchOf(task)) {
        const { repoRoot, grepAllowedDirs } = getConfig();
        // A stacked task builds on its chain branch tip, not the shared checkout's working tree (null for every non-stacked task).
        const guardRef = resolveGroundingRef(task, repoRoot);
        const existsAtRef = guardRef ? (p) => !!resolveAtRef(repoRoot, guardRef, p, grepAllowedDirs) : null;
        const revisionCount = typeof task.revisionCount === 'number' ? task.revisionCount : 0;
        const pathStage1 = runPlanPathStage(task, stripPrinciplesSection(task.planResponse), repoRoot);
        if (pathStage1) {
          appendHistoryEvent(task, 'blocked', pathStage1.reason);
          return { succeeded: true, blocked: true, blockedReason: pathStage1.reason, blockedStage: 'pre-implement' };
        }
        let preImplementGuard = planTargetGuard({ ...task, revisionCount }, stripPrinciplesSection(task.planResponse), repoRoot, grepAllowedDirs, existsAtRef);
        if (preImplementGuard.revise) {
          // A revise is NOT a finished draft (it used to return succeeded:true with no implementResponse, which reached review empty).
          // Re-plan in the same attempt with the guard's feedback, then re-check the new plan before implement runs.
          task.revisionCount = preImplementGuard.revise.revisionCount;
          appendHistoryEvent(task, 'revise', preImplementGuard.revise.feedback);
          task._planCritiqueFeedback = [preImplementGuard.revise.feedback];
          const rePlan = await runPlanPass(task, {
            maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, projectSearchFetch, attempt, runOrientPassFn, orientReuseFn, recordModelCall,
          });
          delete task._planCritiqueFeedback;
          if (rePlan.needsClarification) return { succeeded: true, blocked: false, needsClarification: true };
          if (rePlan.blocked) return { succeeded: true, blocked: true, blockedReason: rePlan.blockedReason, blockedStage: rePlan.blockedStage };
          // revisionCount is now 1, so the guard blocks on a still-missing target instead of revising again.
          const pathStage2 = runPlanPathStage(task, stripPrinciplesSection(task.planResponse), repoRoot);
          if (pathStage2) {
            appendHistoryEvent(task, 'blocked', pathStage2.reason);
            return { succeeded: true, blocked: true, blockedReason: pathStage2.reason, blockedStage: 'pre-implement' };
          }
          preImplementGuard = planTargetGuard({ ...task, revisionCount: task.revisionCount }, stripPrinciplesSection(task.planResponse), repoRoot, grepAllowedDirs, existsAtRef);
          if (preImplementGuard.revise) preImplementGuard = { blocked: true, reason: preImplementGuard.revise.feedback };
        }
        if (preImplementGuard.blocked) {
          appendHistoryEvent(task, 'blocked', preImplementGuard.reason);
          return {
            succeeded: true,
            blocked: true,
            blockedReason: preImplementGuard.reason,
            blockedStage: 'pre-implement',
          };
        }
      }

      // Pre-implement path-existence gate for pipeline_debrief (the same exists:false logic the
      // review-vote uses, run BEFORE the slow implement call so a fabricated path is never
      // spent on). Reject-only: the blocked shape matches the planTargetGuard block above.
      if (resolveSourceName(task) === 'pipeline_debrief' && typeof task.planResponse === 'string' && task.planResponse) {
        const { repoRoot: debriefRepoRoot } = getConfig();
        const debriefMissing = missingBacktickPaths(stripPrinciplesSection(task.planResponse), debriefRepoRoot);
        if (debriefMissing.length) {
          const reason = `Pre-implement path check: plan names file(s) that do not exist in the repo: ${debriefMissing.join(', ')}`;
          appendHistoryEvent(task, 'blocked', reason);
          return { succeeded: true, blocked: true, blockedReason: reason, blockedStage: 'pre-implement' };
        }
      }

      const literalEditResult = tryDeterministicLiteralEdit(task, attempt);
      if (literalEditResult) return literalEditResult;

      // Plan critique (component 4): check the grounded plan for mechanical gaps before the
      // implement ladder burns turns. A deterministic pre-filter does the high-value checks;
      // a small qwen2.5:3b call on its own lock key is the semantic fallback. Advisory --
      // "gaps" triggers exactly one bounded re-plan. Default OFF (=== 'true' to enable).
      if (resolveSourceName(task) === 'adhoc'
          && process.env.AGENT_MANAGER_ADHOC_PLAN_CRITIQUE === 'true'
          && !task._planCritiqueRevised) {
        try {
          const critique = await runPlanCritiqueFn(task, { maybeLockedOn });
          recordPlanCritique(attempt, { verdict: critique.verdict, gapCount: critique.gaps.length, viaModel: critique.viaModel });
          appendHistoryEvent(task, 'plan-critique-done', critique.verdict === 'ok' ? 'ok' : `${critique.gaps.length} gap(s): ${critique.gaps.map((g) => g.split(' ')[0]).join(',')}`);
          if (critique.verdict === 'gaps') {
            task._planCritiqueFeedback = critique.gaps;
            task._planCritiqueRevised = true;
            if (critique.gaps.some((g) => g.startsWith('SCOPE_TOO_BIG'))) {
              task._decomposeHint = critique.gaps.find((g) => g.startsWith('SCOPE_TOO_BIG'));
            }
            const rePlan = await runPlanPass(task, {
              maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, projectSearchFetch, attempt, runOrientPassFn, orientReuseFn,
            });
            delete task._planCritiqueFeedback;
            if (rePlan.needsClarification) return { succeeded: true, blocked: false, needsClarification: true };
          if (rePlan.blocked) return { succeeded: true, blocked: true, blockedReason: rePlan.blockedReason, blockedStage: rePlan.blockedStage };
          }
        } catch (e) {
          if (isForgePause(e)) throw e;   // the Forge family holds the GPU: pause the whole draft (it resumes later) -- never degrade to 'skipped'
          appendHistoryEvent(task, 'advisory', `plan-critique errored (non-fatal): ${String(e && e.message || e).slice(0, 160)}`);
        }
      }

      // adhoc-shaped tasks implement via a single LOCAL write-agentic pass in an isolated
      // worktree instead of the blind JSON-diff pass below -- see draftAdhocBranch().
      // Every path there returns a final draftTask result; nothing here calls Claude.
      if (resolveSourceName(task) === 'adhoc') {
        return await draftAdhocBranch(task, {
          maybeLocked, recordModelCall, attempt, resolvedLocalCall, resolvedCallIsLocal,
          draftAdhocViaLocalAgenticWriteFn,
        });
      }

      // research_task implements via a real agentic Claude (WebSearch/WebFetch) call -- see
      // draftResearchBranch(). Same "the agentic pass already produced the final artifact,
      // skip the local plan/critique/revision loop" reasoning as the adhoc branch.
      if (task.domain === 'research' || isResearchDomainTask(task)) {
        return await draftResearchBranch(task, { recordModelCall, draftResearchImplementFn, attempt });
      }

      // BOUNDARY: This is the plan→implement seam. DSPy's ChainOfThought achieves
      // a comparable "reason before answer" effect with a single call (one extra
      // prepended `reasoning` field, see docs/research/dspy-chain-of-thought.md).
      // We deliberately keep two separate calls here because:
      //   (a) the single-flight lock (src/single-flight-lock.js) must be released
      //       between plan and implement so other lanes are not starved during
      //       multi-turn agentic work (2026-08-22 fix);
      //   (b) runPlanCritique (src/plan-critique.js) needs the gap between calls;
      //   (c) bestPriorPlan enables partial retry (keep plan, redo implement only).
      const implementOutcome = await runImplementPass(task, {
        maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink,
      }, { recordModelCall, attempt });
      if (implementOutcome.done) return implementOutcome.result;
    }

    // Hard pre-critique guard (2026-09-16, recovering a real approved-but-lost fix --
    // see draft-file-guard.js's own header): if the implement response names file(s)
    // that do not exist in the repo (and are not a legitimate create-mode target), block
    // BEFORE critique/revision spends a turn revising phantom code. This is the single
    // rejection cause shared by the costliest fulfillment candidate reworks (observability_
    // fix et al) -- catching it here, before review, removes an entire review+redraft
    // cycle per occurrence. missingFileCheck's signature is (draftText, repoRoot,
    // extraRoots) -- positional, not an options object.
    //
    // Scoped to candidateFulfillment sources only: a fulfillment candidate's Files: line
    // is always THIS repo's own real path (see e.g. pipeline_forensics_fix's own
    // registration comment: "the candidate's Files: line is always this pipeline's OWN
    // src/..."), so a citation that resolves nowhere really is a fabrication. A
    // generator/recommendation-stage source (deep_dive, arch_discovery, product_spec_
    // outline, ...) legitimately cites paths that don't resolve against THIS repoRoot --
    // an external project's own file (deep_dive) or a not-yet-real target the outline is
    // merely proposing -- so the guard must not run for those at all.
    if (isCandidateFulfillmentSource(resolveSourceName(task))
      && typeof task.implementResponse === 'string' && task.implementResponse.length > 0) {
      const { repoRoot, grepAllowedDirs } = getConfig();
      const guardResult = missingFileCheck(task.implementResponse, repoRoot, grepAllowedDirs);
      if (guardResult.blocked) {
        appendHistoryEvent(task, 'blocked', guardResult.reason);
        // HUB0091 grounding-refresh fallback: the FALSE-POSITIVE/fabrication was
        // detected (the draft names a file that resolves nowhere) -- BEFORE this
        // escalates to a blocked/needs-clarification dead end, try one
        // deterministic re-grounding: if the target symbol lives in exactly one
        // OTHER real file, refresh promptContext to it (line-anchored window,
        // no localRejectCount advance) and requeue as immediately re-draftable.
        const refresh = tryGroundingRefreshFallback(task);
        if (refresh) return refresh;
        return {
          succeeded: true,
          blocked: true,
          blockedReason: guardResult.reason,
          blockedStage: 'pre-critique',
        };
      }
    }

    // Hard citation gate (2026-09-16): BEFORE critique/revision scores the implement
    // pass, reject a draft that cites any file path or line number the harness-search
    // pre-filter never actually listed in task.promptContext.harnessFiles -- the
    // contrast-confirmed failure mode (citing files/lines the model was never shown)
    // collapses to a single cheap rejection instead of burning 3 retry cycles.
    // Keyed on the in-memory checklist, not a disk re-grep; a source with no
    // harnessFiles (harness-search skipped) passes through untouched.
    if (typeof task.implementResponse === 'string' && task.implementResponse.length > 0) {
      const gate = checkCitationsAgainstHarnessFiles(task.implementResponse, (task.promptContext && task.promptContext.harnessFiles) || []);
      if (!gate.valid) {
        const desc = gate.failures.map((f) => f.path + (f.line != null ? ':' + f.line : '') + ' (' + f.reason + ')').join('; ');
        appendHistoryEvent(task, 'blocked', 'harness-citation gate: ' + desc);
        return {
          succeeded: true,
          blocked: true,
          blockedReason: desc,
          blockedStage: 'pre-critique',
        };
      }
    }
    // TODO: strip mode -- remove bad citations and continue instead of rejecting.

    // HUB0131 (1/2): brain_dump_sort drafts skip the critique model call entirely --
    // plan + implement are enough for this source and the critique pass only burns a
    // local-model turn. The audit log is best-effort: a log failure must NOT abort the
    // pipeline. concludeDraft() runs first so the draft still lands a well-formed
    // 'draft-done'/'needs-review' record (and task.status flips) exactly like the
    // normal success path, then the sentinel below -- which still carries the
    // succeeded/blocked contract keys main() keys on -- is returned.
    if (resolveSourceName(task) === 'brain_dump_sort') {
      try {
        const { pipelineDir } = getConfig();
        logPipelineEvent(pipelineDir, 'critique-skipped', {
          taskId: task.id,
          source: resolveSourceName(task),
        });
      } catch { /* best-effort -- an audit failure must not abort the pipeline */ }
      appendHistoryEvent(task, 'critique-skipped', 'brain_dump_sort -- critique pass skipped by design (HUB0131)');
      concludeDraft(task);
      return { succeeded: true, blocked: false, skipped: true, reason: 'brain_dump_sort', issues: [] };
    }

    await runCritiqueAndRevision(task, {
      maybeLocked, resolvedCallIsLocal, resolvedLocalCall, profileSupportsThink, attempt, recordModelCall,
    });

    // Grounding gate fired inside critique (see runCritiqueAndRevision): the draft is
    // already stamped blockedStage/blockedReason -- dispose it exactly like the
    // postImplementCheck disposition in runImplementPass, before concludeDraft.
    if (task.blockedStage) {
      // HUB0091 grounding-refresh fallback: between this FALSE-POSITIVE-style
      // rejection and the needs-clarification escalation that follows it (a
      // blockedStage:'review' rejection that burns MAX_LOCAL_REJECT_RETRIES then
      // parks with a human), try one deterministic re-grounding against the
      // single other real file holding the target symbol. No localRejectCount
      // advance, no review-task.js routing -- the refreshed task re-drafts now.
      const refresh = tryGroundingRefreshFallback(task);
      if (refresh) return refresh;
      return { succeeded: true, blocked: true, blockedReason: task.blockedReason };
    }

    concludeDraft(task);

    return { succeeded: true, blocked: false };
  } catch (e) {
    console.error('[local-draft] runDraftPasses failed:', e.stack || String(e));
    if (e.cause) console.error('[local-draft] draftTask cause:', e.cause.stack || String(e.cause));
    return { succeeded: false, reason: e.message };
  }
}

async function main() {
  const taskPath = process.argv[2];
  if (!taskPath) {
    process.stdout.write(JSON.stringify({ succeeded: false, reason: 'usage: node local-draft.js <draft.json>' }));
    return;
  }

  let task;
  try {
    task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  } catch (e) {
    process.stdout.write(JSON.stringify({ succeeded: false, reason: `Could not read/parse task JSON: ${e.message}` }));
    return;
  }

  // 2026-11-04, this task: pre-flight conflict check. Run BEFORE draftTask to catch file
  // overlap with other open branches EARLY. If a conflict is detected, block the draft with a
  // needs-human-decision verdict so a human can decide which branch to keep. This prevents the
  // class of 13 branches that all failed with "it conflicts with # other open branch(#)" because
  // the check ran after work was already done.
  const pipelineDir = path.dirname(path.dirname(taskPath)); // taskPath is <pipelineDir>/queue/<state>/<id>.json
  const repoRoot = path.dirname(pipelineDir);
  try {
    const proposedFiles = task.promptContext?.proposeFiles || task.promptContext?.files || [];
    if (proposedFiles.length) {
      const openBranches = [];
      const pendingDir = path.join(pipelineDir, 'queue', 'pending');
      if (fs.existsSync(pendingDir)) {
        const files = fs.readdirSync(pendingDir).filter(f => f.endsWith('.json'));
        for (const file of files) {
          if (file === `${task.id}.json`) continue; // Skip self
          try {
            const otherTask = JSON.parse(fs.readFileSync(path.join(pendingDir, file), 'utf8'));
            if (otherTask.id?.startsWith('adhoc/triage-queue')) continue;
            const match = otherTask.id?.match(/^agent\/(.+)$/);
            if (match) {
              const branch = match[1];
              const { execFileSync } = require('child_process');
              try {
                const out = execFileSync('git', ['diff', '--name-only', 'origin/main', `origin/${branch}`], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 30_000 });
                openBranches.push({ branch, files: out.split('\n').map(l => l.trim()).filter(Boolean) });
              } catch (e) {
                // Skip branches that can't be checked
              }
            }
          } catch (e) {
            // Skip unreadable
          }
        }
      }
      
      const conflicts = [];
      for (const open of openBranches) {
        const overlap = proposedFiles.filter(pf => open.files.includes(pf));
        if (overlap.length) {
          conflicts.push({ branch: open.branch, files: overlap });
        }
      }
      
      if (conflicts.length) {
        const reason = `it conflicts with ${conflicts.length} other open branch(es) that touch the same files (${conflicts.map(c => c.branch).join(', ')}); keep one`;
        task.needsHumanDecision = { verdict: 'needs-human-decision', reason, conflicts };
        task.status = 'needs-clarification';
        process.stdout.write(JSON.stringify({ succeeded: true, blocked: true, blockedReason: reason, blockedStage: 'pre-implement' }));
        return;
      }
    }
  } catch (e) {
    // Best-effort: a conflict check failure must never break the draft
    console.error(`Conflict check failed: ${e.message}`);
  }

  // FF-2/2a: the first claim of a task in a Rust repo checks for cargo once and records it
  // (src/lib/cargo-check.js). A missing cargo is a task-log line only; the draft is not failed.
  try {
    for (const msg of checkCargoOnce({ repoRoot, pipelineDir })) appendHistoryEvent(task, 'toolchain-check', msg);
  } catch (e) {
    console.error(`Toolchain check failed: ${e.message}`);
  }

  // Defense-in-depth (2026-09-07): scripts/local-worker.sh's own claim step already
  // deletes pinnedWorker the moment it `mv`s a task out of pending/ (a one-shot operator
  // assignment shouldn't keep re-attracting the same task to the same lane on some later
  // ordinary requeue -- see that script's own comment). That happens in a separate bash+
  // node subprocess before this process even starts, so it can't be un-done here -- but
  // stripping it again from THIS process's own in-memory copy costs nothing and closes
  // off any path (a resumed leftover-drafting item that skipped the claim step, a future
  // code path that reads the task some other way) where a stale pin could survive into
  // whatever writeTaskJson persists next, instead of being a live guess about which path
  // missed it.
  if (task.pinnedWorker) delete task.pinnedWorker;

  // Flush every Pipeline-History checkpoint to disk the moment it's recorded, so a long
  // draft's progress (draft-started, plan-done, harness-search, implement-done, ...) shows
  // up in the dashboard while the draft is still running -- and survives the worker being
  // killed mid-draft (chat preempt, stop.sh) instead of vanishing with the process. The
  // authoritative writeTaskJson below still runs on completion; these are additive.
  setHistoryPersistHook(() => {
    try { writeTaskJson(taskPath, task); } catch (_) { /* best-effort */ }
  });

  // 2026-09-07 (Grimmethy, live-testing the Workers-tab assign-task override: "kicking
  // out the old task but not loading in the task I selected"): root-caused via
  // local-worker-<instance>.log -- draftTask() CAN throw uncaught (confirmed live:
  // "Error: gpu-arbiter: cancelled while waiting", "'draft' ticket ... timed out waiting
  // to reach the head of the queue", both real outcomes of chat-preempt's/assign-task's
  // own cancel/kill mechanisms doing exactly what they're supposed to do to a lower-
  // priority in-flight call). Before this fix, an uncaught rejection here meant `main()`
  // died before EVER reaching the process.stdout.write below -- local-worker.sh's
  // `draft_result="$(node local-draft.js ...)"` captured empty stdout, and its own
  // visible "draft call failed for X: %s" log line printed that empty string, hiding the
  // real reason in a different log file (LOG_FILE, this call's stderr) an operator would
  // have to already know to go look at. Catching it here and returning the same
  // {succeeded:false, reason} shape the two parse-error branches above already use means
  // the real reason always reaches BOTH the visible per-tick log line and (via
  // local-worker.sh's normal draft_succeeded===false handling) the task's own retry/
  // infra-requeue bookkeeping, instead of a crash bypassing that entirely.
  let result;
  try {
    result = await draftTask(task);
  } catch (e) {
    // Classify the throw into the closed pipeline-error taxonomy (src/pipeline-errors.js)
    // so a transient local-model outage / rate limit (service-unavailable -> requeue) is
    // distinguishable from a permanent invalid-request/conflict/not-found (fail). Additive
    // fields only: local-worker.sh's existing succeeded/reason handling is unchanged.
    const classified = fromLocalModelFailure(e, { service: 'local-model' });
    result = {
      succeeded: false,
      reason: `draftTask threw: ${e && e.message ? e.message : e}`,
      errorKind: classified.kind,
      retryDecision: retryDecision(classified),
    };
    process.stdout.write(JSON.stringify(result));
    return;
  }
  // Persist whatever pass results/status landed on the task, even when blocked -- so the
  // caller can move the file and the blocked reason travels with it.
  if (result.succeeded) {
    if (result.blocked) {
      task.blockedReason = result.blockedReason;
      if (result.blockedStage) task.blockedStage = result.blockedStage;
    }
    writeTaskJson(taskPath, task);
  }
  // Housekeeping: drop worklogs for tasks that have left the pre-merge queue (reached
  // done/ or gone). Cheap, best-effort, and runs on every draft so queue/worklogs/ stays
  // bounded even when the apply loop (the other prune caller) is disabled.
  try { pruneWorkLogs(); } catch (_) { /* best-effort */ }
  process.stdout.write(JSON.stringify(result));
  // Developer case (mode on only): runs after the result is saved and written. Never throws; does not write the task file or stdout.
  // Developer-case turn (mode on only, see developer-case-lane-end.js). Runs after the result is written; the process waits for it. Never writes the task file or stdout.
  try { await runPendingDeveloperTurn(task); } catch (_) { /* best-effort */ }
}

// ---------------------------------------------------------------------------
// HUB0091 grounding-refresh fallback (draft-time): fired BETWEEN FALSE-POSITIVE
// detection (a candidate whose premise/edits no longer land -- the model's FALSE
// POSITIVE verdict / non-compliant implement output) and the needs-clarification
// escalation that would otherwise park it with a human. The draft's cited files
// are stale (anchorConfidence 'none', empty context -- see
// blocked-task-classifiers.js's hasUnreliableGrounding), so before escalating we
// try one deterministic re-grounding:
//   (a) extract ONE target symbol from the candidate body
//       (task.promptContext.rawText -- the same field acceptance-criteria.js reads);
//   (b) grep the repo, constrained to getConfig().grepAllowedDirs (the same
//       accessible-roots surface the pre-implement guard in runDraftPasses uses
//       -- repoRoot + grepAllowedDirs);
//   (c) if EXACTLY ONE different file (not already in promptContext.files) holds
//       the symbol, refresh promptContext.files to it and promptContext.fetchedFiles
//       to a line-anchored content WINDOW around the real symbol definition
//       (bounded slice, not a whole-file read -- the candidate-path-grounding /
//       context-trim-sweep windowing convention), anchorConfidence 'strong'
//       (never 'none' -- 'none' + no context is what the unreliable-grounding
//       classifier treats as bad grounding);
//   (d) log a 'grounding-refresh' history event via appendHistoryEvent and clear
//       the stale block stamps so the task is immediately re-draftable.
// It does NOT touch task.localRejectCount (no increment, no assignment) -- the
// MAX_LOCAL_REJECT_RETRIES budget in reject-retry-check.js is untouched, and the
// requeue path here never routes through review-task.js (no import, no call).
function tryGroundingRefreshFallback(task) {
  try {
    if (task.source === 'staleness_audit') return null;
    const pc = (task && task.promptContext) || {};
    // (a) single target symbol from the candidate body -- first plausible
    //     identifier (length >= 4 avoids 'the'/'not'/'and' noise; no LLM call).
    const rawText = String(pc.rawText || '');
    const symMatch = rawText.match(/`?([A-Za-z_$][A-Za-z0-9_$]{3,})`?/);
    if (!symMatch) return null;
    const symbol = symMatch[1];

    // (b) repo grep via the config's accessible roots (repoRoot + grepAllowedDirs).
    let repoRoot, grepAllowedDirs;
    try { ({ repoRoot, grepAllowedDirs } = require('./config.js').getConfig()); } catch { return null; }
    if (!repoRoot) return null;
    const dirs = (Array.isArray(grepAllowedDirs) ? grepAllowedDirs : []).filter(Boolean);

    const alreadyGrounded = (pc.fetchedFiles || []).some((f) => f && f.context && f.anchorConfidence && f.anchorConfidence !== 'none');
    if (alreadyGrounded) return null; // nothing to fix -- only fire on the ungrounded shape
    const currentFiles = new Set((Array.isArray(pc.files) ? pc.files : []).map((f) => (f && f.path) ? f.path : String(f || '')));
    // Bounded literal-text scan of the accessible roots (depth-limited, code/
    // doc extensions only) -- the same dirs the rest of the draft path greps
    // (getConfig().grepAllowedDirs), so the search stays in-repo.
    const candidates = new Set();
    const symRe = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    const scan = (dir, depth) => {
      if (depth > 4 || candidates.size > 50) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (!/^\.|^node_modules$/.test(e.name)) scan(full, depth + 1); continue; }
        if (!/\.(js|ts|jsx|tsx|mjs|cjs|py|sh|md|json)$/.test(e.name)) continue;
        try { if (symRe.test(fs.readFileSync(full, 'utf8'))) candidates.add(path.relative(repoRoot, full).split(path.sep).join('/')); } catch { /* unreadable -- skip */ }
      }
    };
    const roots = dirs.length ? dirs : [''];
    for (const d of roots) scan(path.join(repoRoot, d), 0);
    if (candidates.size === 0) return null;

    // (c) gate on EXACTLY ONE different file (different from every currently
    //     cited file) -- otherwise fall through to the needs-clarification
    //     escalation, untouched.
    const differentFiles = [...candidates].filter((p) => !currentFiles.has(p));
    if (differentFiles.length !== 1) return null;
    const target = differentFiles[0];

    // Line-anchored window around the real symbol definition (bounded slice of
    // ~40 lines, same windowing convention as context-trim-sweep.js's
    // windowFile / candidate-path-grounding's anchored fetch -- NEVER a whole
    // file read).
    const abs = path.isAbsolute(target) ? target : path.join(repoRoot, target);
    let context = '';
    try {
      const lines = fs.readFileSync(abs, 'utf8').split('\n');
      let defLine = -1;
      const re = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[=(]`);
      for (let i = 0; i < lines.length; i++) { if (re.test(lines[i])) { defLine = i; break; } }
      const start = Math.max(0, defLine - 20);
      const end = Math.min(lines.length - 1, (defLine >= 0 ? defLine : 0) + 20);
      context = lines.slice(start, end + 1).join('\n').slice(0, 24000);
    } catch { return null; }
    if (!context) return null;

    pc.files = [target];
    pc.fetchedFiles = [{ path: target, context, anchorConfidence: 'strong' }];
    // (d) history event + immediate re-draftability (no localRejectCount touch,
    //     no review-task.js routing -- clear the stale stamps only).
    try { appendHistoryEvent(task, 'grounding-refresh', `grounding-refresh: refreshed to ${target}, symbol ${symbol}`); } catch { /* best-effort */ }
    delete task.blockedStage;
    delete task.blockedReason;
    delete task.needsClarification;
    delete task.priorRejectionFeedback;
    delete task.implementResponse; // stale FALSE-POSITIVE output -- force a fresh redraft against the real file
    return { succeeded: true, blocked: false, requeued: true, groundingRefresh: { symbol, target } };
  } catch {
    return null; // any failure falls straight through to the existing escalation
  }
}

module.exports = { skipPlanForExactPatch, skipPlanForNamedChange, applyNamedChangePlanSkip, reusePriorPlanForContinuation, isDeterministicChecklist, runPlanPass, runPlanPathStage, draftTask, tryPreDispatchGate, selectDraftStrategy, resolveCallOpts, findUnverifiedEdit, extractCandidateSnippet, parseCandidateSplit, concludeDraft, draftDoneDetail, computeImplementBudget, computePlanNumPredict, planIsThin, bestPriorPlan, refreshCandidateFetchedFiles, isCandidateFulfillmentSource, RETRY_TEMPERATURE, SPLIT_TRUNCATION_MAX_RETRIES, localOllamaLockKey, callImplementModel, installStdoutEpipeGuard, tryGroundingRefreshFallback, attemptSeedReroll, applyPlanAcceptanceCriteria };

// 2026-09-17, pipeline hardening: process.stdout is an EventEmitter -- a write that hits a
// broken pipe (the parent shell/Python reader already exited, e.g. because IT crashed on
// something unrelated) fails asynchronously as an 'error' event, not a thrown exception,
// so it is NOT caught by the try/catch already wrapping draftTask() above. With no
// listener, Node's default behavior for an unhandled stream 'error' is to crash the WHOLE
// process -- confirmed live: a task testing the Python<->Node plumbing chain hit a broken
// streaming path on the Python side ('FakeProc' object has no attribute 'poll'), which
// closed its read end while this process's own final process.stdout.write was still in
// flight; the resulting EPIPE killed local-draft.js outright, and local-worker.sh's
// wrapping bash loop -- which never crashes itself, so nothing restarted this lane's
// underlying work -- was left running with no visible sign anything had gone wrong (the
// worker's own log file, redirected from this same now-defunct process, simply went
// silent for the rest of the incident). A broken pipe here means only that whoever was
// going to read this run's result is already gone; the RIGHT behavior is to note that and
// exit cleanly, not to take the whole worker down with it. Exported (rather than inlined
// in the require.main block below) so it's independently testable without spawning a real
// subprocess and simulating an OS-level broken pipe.
function installStdoutEpipeGuard(label, stream = process.stdout) {
  // `stream` is injectable so tests can drive this against a throwaway EventEmitter
  // instead of the real process.stdout -- emitting a synthetic 'error' on the real stream
  // leaves it internally marked errored/destroyed for the rest of the process, which broke
  // the test runner's own stdout-based TAP reporting the first time this was tried.
  stream.on('error', (err) => {
    if (err && err.code === 'EPIPE') {
      // The result channel is broken: the reader already exited, so this run's result was
      // lost. Surface that on stderr (the worker log) instead of exiting silently. Exit code
      // stays 0 on purpose -- see the 2026-09-17 comment above.
      try { process.stderr.write(`[${label}] stdout broken pipe (EPIPE): result not delivered, parent reader already exited\n`); } catch (_) { /* stderr may also be broken */ }
      process.exitCode = 0;
      return;
    }
    // Anything else on stdout is unexpected enough to want visible on stderr, but still
    // not worth crashing over -- this process's real job (draftTask) already ran; only
    // the final write of its result failed.
    try { process.stderr.write(`[${label}] stdout write failed (non-fatal): ${err && err.message}\n`); } catch (_) { /* stderr may also be broken; nothing more to do */ }
  });
}

if (require.main === module) {
  // Scoped to the CLI entry, not module load -- this file's exports (draftTask et al.) are
  // required as a library by other long-running processes and tests that must keep Node's
  // normal stdout error behavior, not silently inherit a guard meant only for this
  // standalone subprocess's own stdout.
  installStdoutEpipeGuard('local-draft');
  main();
}
