'use strict';

// draft-context.js -- extracted from src/local-draft.js ([[hub-task-integration]] node-module decompose).

const { parsePlanUnits } = require('../plan-units.js');
const { namedFileSizes } = require('../named-file-sizes.js');
const path = require('path');
const { sharedInstancesDir } = require('../instances-dir.js');
const { buildPlanGrounding } = require('../plan-grounding.js');
const { appendHistoryEvent, setHistoryPersistHook } = require('../task-history.js');
const {
  beginDraftAttempt, recordPlan, recordImplement, recordCritique, recordOrient, recordPlanCritique, recordFactCheck, factCheckRecordInput, clarificationHistoryDetail, recordTier, finalizeDraftAttempt,
} = require('../draft-attempt-record.js');
const { appendTierWorkLog, pruneWorkLogs } = require('../work-log.js');
const { providerFor, labelFor, resolveModelProfile } = require('../model-provider.js');
const { getConfig, ensureRegistered } = require('../config.js');
const { withLock: defaultWithLock } = require('../single-flight-lock.js');

// Passes whose model calls each take their own GPU ticket (multi-turn tool loops); maybeLocked runs them without a whole-pass lock.
const PER_CALL_LOCKED_PASSES = Object.freeze(new Set(['local-agentic-write']));
const gpuArbiter = require('../gpu-arbiter.js');
const { parseClarificationOptions, formatSubTaskProposalsForReview, BUILD_CHOICE_RE } = require('../agentic-draft-common.js');
const { runDecomposePassIfAvailable } = require('../decompose-pass-route.js');
const { checkDraft } = require('../fact-checker.js');
const { resolveSourceName, getRegisteredSource } = require('../task-source-registry.js');
const { writeHeartbeatFile } = require('../heartbeat.js');
const { loadTaskImages } = require('./task-images.js');
const { localOllamaLockKey, writeTaskJson, researchClaudeStatus, isResearchDomainTask, draftDoneDetail, concludeDraft } = require('./draft-lifecycle.js');
const { isLeafTask } = require('./task-leaf.js');
const { shapeBlocksDecompose, stampTaskShape } = require('../task-shape.js');

// ', N turns' (and ', stopped: <reason>') for the implement-done line, from the run's implementTurns (src/local-agentic-write-draft.js); '' when unknown.
function turnsNote(task) {
  const t = task && task.implementTurns;
  if (!t || typeof t.turnsUsed !== 'number') return '';
  return `, ${t.turnsUsed} turn(s)${t.cap ? ` of ${t.cap}` : ', no cap'}${t.stoppedBy ? `, stopped: ${t.stoppedBy}` : ''}`;
}

function resolveDraftContext(task, { localCall, withLockFn }) {
  // Resolved here rather than as a static default param: the right backend depends on the
  // task's reasoning tier (model-provider.js's reasoningTierFor()), which isn't known
  // until the task object itself is in hand -- passing the whole task (not just
  // task.source) lets a per-instance task.reasoningTier override take effect, e.g. Brain
  // Dump #77's automatic high-reasoning retry for a needs-clarification task. Explicit
  // test/caller overrides (localCall passed in) always win -- this only fills the gap
  // production code leaves (local-draft.js's own main() calls draftTask(task) with no
  // second argument at all).
  // 2026-08-24 (model-profile-registry.js): when the task's own source declares a
  // modelProfile, its model/numCtx/numPredict become defaults for every real call below --
  // spread BEFORE each call site's own opts so a pass's own tuned numPredict (plan=1400,
  // critique=900, ...) still wins over the profile's generic default, while model/numCtx
  // (never set by any call site's own opts today) reliably take effect. Skipped entirely
  // for an injected localCall (test/caller override) -- that already wins outright, same
  // as it always has; wrapping it here would silently change what a test believes it's
  // calling.
  const modelProfile = resolveModelProfile(task);
  // Vision tasks (lib/task-images.js): promptContext.imagePaths -> base64 `images` on every local call of the task.
  const taskImages = loadTaskImages(task && task.promptContext);
  const profileOverrides = (modelProfile || taskImages.length)
    ? {
      ...(modelProfile ? { model: modelProfile.model, numCtx: modelProfile.numCtx, numPredict: modelProfile.numPredict } : {}),
      ...(taskImages.length ? { images: taskImages } : {}),
    }
    : null;
  const baseLocalCall = localCall || providerFor(task).call;
  const profileWrappedCall = profileOverrides && !localCall
    ? (opts) => baseLocalCall({ ...profileOverrides, ...opts })
    : baseLocalCall;
  // Side-finding capture (2026-09-05, side-finding.js) defaults to on for every call --
  // opt a source out via `strictOutputOnly: true` on its registerTaskSource() entry when
  // its implement pass MUST come back clean/parseable-only (brain_dump_sort's classify
  // JSON, a digest-verdict pass, decompose's JSON array, path-prefetch-resolve) and
  // couldn't tolerate an interleaved SIDE-FINDING: block. Read off the registry (not a
  // hardcoded source-name list) same as candidateFulfillment/emptyApproval/etc. already
  // are -- see isCandidateFulfillmentSource's own comment for why a hardcoded array was
  // rejected here before.
  const sourceEntry = getRegisteredSource(resolveSourceName(task));
  const allowSideFindings = !(sourceEntry && sourceEntry.strictOutputOnly);
  const resolvedLocalCall = allowSideFindings
    ? profileWrappedCall
    : (opts) => profileWrappedCall({ ...opts, allowSideFindings: false });
  // 2026-08-24 (root-caused live: every brain_dump_sort draft failed outright with
  // "does not support thinking" for as long as the brain-dump-cheap-local profile
  // existed) -- unlike model/numCtx/numPredict above, `think` can't just join
  // profileOverrides: every call site below passes its OWN explicit think value as part
  // of `opts` (plan/critique/revise: true; implement: !hasFixedLiterals), and opts is
  // spread AFTER profileOverrides in resolvedLocalCall above, so a profile-level think
  // override would never actually take effect no matter what value it held. Each call
  // site below now ANDs its own reasoning-needed value with this, instead.
  const profileSupportsThink = !modelProfile || modelProfile.think !== false;

  // Real plan/implement lock split (2026-08-22, Grimmethy: "build it now" -- see
  // single-flight-lock.js's own header for the full incident this fixes). Every real
  // resolvedLocalCall() invocation below -- plan, the non-A/B implement branch, critique,
  // revision -- shares the SAME resolved backend for one draftTask() call (it's computed
  // once, above), so this is computed once too rather than re-checked at each call site.
  // Deliberately based on labelFor(task) ALONE, not on whether localCall was injected --
  // an earlier version of this gated on `!localCall` too (skip locking whenever a test
  // supplies a mock call), but that conflated "is this call actually local" with "are we
  // in a test," which meant a test asserting real locking behavior for a normal task
  // would have to leave localCall unset and make a real Ollama/Claude call to exercise
  // it. A real flock acquire/release is single-digit milliseconds (confirmed live) --
  // cheap enough that tests just inject withLockFn as a lightweight in-memory spy instead
  // (see local-draft.test.js), and production behavior stays exactly what labelFor(task)
  // says regardless of how a test wires the rest of this function. For adhoc, the IMPLEMENT
  // path is a single write-agentic pass (draftAdhocBranch) which manages its own lock; for
  // research (when opted into Claude), the implement call is a Claude call that never
  // touches the local GPU. For every other task, plan and implement resolve to the SAME
  // backend, so locking around each call individually (rather than one lock spanning the
  // whole function) costs a few extra flock round-trips in exchange for never holding the
  // lock across an off-GPU call by construction.
  // labelFor(task) can genuinely return undefined now (LOCAL_MODEL has no hardcoded
  // fallback string as of the earlier fix today -- see local-client.js's own comment) --
  // treat that the same safe-default way as everywhere else in this codebase treats an
  // unresolved label ("assume local, lock" rather than risk skipping a real local call's
  // protection): `(label || '')` so `.startsWith` never throws on undefined, and an empty
  // string correctly fails the 'claude:' prefix check.
  const resolvedLabel = labelFor(task) || '';
  const resolvedCallIsLocal = !resolvedLabel.startsWith('claude:');
  const instancesDir = sharedInstancesDir(getConfig().pipelineDir);
  // Locked per-model, not globally (2026-08-25 -- see single-flight-lock.js's own header
  // for the full "worker-1 and reasoning taking turns" incident this fixes): resolvedLabel
  // IS the resolved local model name whenever resolvedCallIsLocal is true (labelFor()
  // returns the bare model string for local, "claude:<model>" otherwise), so it's reused
  // directly as the lock key -- no separate resolution needed.
  // Restores the 2026-08-19 "queued" (waiting on the lock) vs "working" (actually
  // computing) heartbeat distinction that the 2026-08-22 plan/implement lock split
  // (see the header comment on local-worker.sh's own draft_display_model block) made
  // bash unable to report any more -- the real wait now happens right here, inside this
  // node process, so this is the one place that can still see it. `pass` labels which
  // sub-call is queued/working (plan/implement/critique/revise/...), same convention
  // local-worker.sh's own write_heartbeat_file calls already use for currentPass.
  // AGENT_MANAGER_INSTANCE_ID is exported by local-worker.sh specifically so a node
  // child can identify itself this way (see review-runner.sh's own identical export and
  // comment) -- best-effort no-op when absent (e.g. a direct CLI/test invocation with no
  // real daemon wrapper) rather than a hard requirement.
  const instanceId = process.env.AGENT_MANAGER_INSTANCE_ID;
  // Route the real GPU wait through the arbiter (priority class 'draft' -- below an
  // interactive chat/Discuss turn and below a reviewer vote), unless a test injected its
  // own withLockFn spy. gpu-arbiter.js wraps single-flight-lock.js's flock and adds the
  // cross-lane priority ordering + cancellation this used to lack.
  const usingInjectedLock = withLockFn !== defaultWithLock;
  // lockKey (2026-09-08, Grimmethy: "fix worker-1" -- see gpu-arbiter.js's own header for
  // the incident): the per-model default lets two DIFFERENT models generate concurrently
  // on the SAME physical GPU, which starved worker-1's light qwen2.5:3b into dozens of
  // hard OLLAMA_TIMEOUTs while worker-reasoning's heavy qwen3.8:27b-q4_K_M ran alongside
  // it. localOllamaLockKey() resolves to the actual Ollama ENDPOINT this call is going
  // to (this process's own OLLAMA_URL), so both draft-class calls below now serialize
  // against any other local model hitting that SAME endpoint, while a call to a genuinely
  // different endpoint (e.g. the P40 VM's AGENT_MANAGER_P40_OLLAMA_URL, which sets its own
  // OLLAMA_URL for that lane) still runs fully independently, exactly as before.
  // A Claude model behind a gateway has a bare label ('claude-haiku-5-5'), so it reads as local above; it has no GPU to queue for.
  const isClaude = (label) => /^claude[-:]/i.test(label || '');
  const maybeLocked = (isLocal, fn, pass) => {
    if (!isLocal) return fn();
    // A multi-turn pass locks per model call inside (local-tool-client.js turnLock takes a 'draft' arbiter ticket for every turn), so it must
    // NOT hold the GPU for the whole pass: held for the pass, an interactive chat/grill turn waited behind a 20-40 min agentic write until its
    // 600 s lock deadline and ended with no reply (2026-12-06/08, the 600 s local-turn wait). Between this pass's turns the interactive place now wins.
    if (PER_CALL_LOCKED_PASSES.has(pass) || isClaude(resolvedLabel)) {
      if (instanceId) writeHeartbeatFile(instancesDir, instanceId, 'working', resolvedLabel, task.id, pass);
      return fn();
    }
    if (instanceId) writeHeartbeatFile(instancesDir, instanceId, 'queued', resolvedLabel, task.id, pass);
    const run = () => {
      if (instanceId) writeHeartbeatFile(instancesDir, instanceId, 'working', resolvedLabel, task.id, pass);
      return fn();
    };
    if (usingInjectedLock) return withLockFn(instancesDir, run, resolvedLabel);
    return gpuArbiter.withGpu(instancesDir, { cls: 'draft', model: resolvedLabel, lockKey: localOllamaLockKey(), taskId: task.id, phase: pass }, run);
  };

  // Same as maybeLocked but keyed on an EXPLICIT model tag for heartbeat/display purposes
  // -- the real serialization key is still localOllamaLockKey() (the shared endpoint), not
  // this model tag, so a sub-call on a different model (e.g. the plan-critique's
  // qwen2.5:3b) no longer runs in parallel with a main-model draft on the SAME physical
  // GPU (that was the exact class of concurrency this fix closes); it still runs in
  // parallel with a draft on a genuinely SEPARATE endpoint.
  const maybeLockedOn = (model, fn, pass) => {
    const key = model || resolvedLabel;
    if (instanceId) writeHeartbeatFile(instancesDir, instanceId, 'queued', key, task.id, pass);
    const run = () => {
      if (instanceId) writeHeartbeatFile(instancesDir, instanceId, 'working', key, task.id, pass);
      return fn();
    };
    if (isClaude(key)) return run();
    if (usingInjectedLock) return withLockFn(instancesDir, run, key);
    return gpuArbiter.withGpu(instancesDir, { cls: 'draft', model: key, lockKey: localOllamaLockKey(), taskId: task.id, phase: pass }, run);
  };

  // profileOverrides is exposed (not just consumed) so callers that want the raw
  // { model, numCtx, numPredict } decision (or null) can reshape it without
  // re-running resolveModelProfile -- e.g. local-draft.js's resolveCallOpts.
  return { resolvedLocalCall, profileOverrides, profileSupportsThink, resolvedCallIsLocal, maybeLocked, maybeLockedOn };
}

function runStalenessFastpath(task, attempt) {
  const { deterministicRecheck } = require('../staleness-fastpath.js');
  const verdict = deterministicRecheck(task, getConfig().repoRoot);
  if (!verdict) return null;
  task.planResponse = 'Deterministic recheck: the original finding came from a scanner rule this pipeline can re-run directly against the file\'s current content -- no search terms or model judgment needed.';
  recordPlan(attempt, { text: task.planResponse, attempts: 0 });
  appendHistoryEvent(task, 'plan-done', 'deterministic recheck, no model call');
  task.promptContext.harnessHits = verdict.hits;
  task.promptContext.harnessFiles = [];
  appendHistoryEvent(task, 'harness-search', `deterministic re-scan, ${verdict.hits.length} hit(s)`);
  task.implementResponse = verdict.reportText;
  recordImplement(attempt, { text: task.implementResponse, note: `deterministic recheck: ${verdict.recommendation}` });
  appendHistoryEvent(task, 'implement-done', `deterministic recheck: ${verdict.recommendation}`);
  task.critiqueOutcome = 'no-issues';
  recordCritique(attempt, { outcome: 'no-issues' });
  appendHistoryEvent(task, 'critique-done', 'no-issues (deterministic report, nothing for a critique pass to add)');
  concludeDraft(task);
  return { succeeded: true, blocked: false };
}

// ui_visibility_audit (2026-09-16, "short-circuit detection-only sources that conclude
// 'no actionable caller' into a fast no-op path that skips the full plan+implement+review
// cycle"): this is the same short-circuit discipline as runStalenessFastpath above, applied
// to the ui_visibility_audit detector. That source (see ui-visibility-audit.js) is purely
// detection-gated: its detector (auditUiVisibility) flags a backend route with NO reference
// in any scanned frontend surface as a CANDIDATE, and the harness-grounded plan/implement
// pass exists to clear the candidate (a deliberately non-dashboard endpoint -> empty
// response) or, only when it is a genuine gap, to build a small dashboard addition. The
// detector's own "resolved" conclusion -- the route is no longer unreferenced (a real caller
// was added, or the route was removed) -- is something we can RE-RUN DETERMINISTICALLY
// against the repo's current content with zero model judgment, exactly as staleness-fastpath
// re-runs the original scanner rule. When it fires, the finding this task was filed for no
// longer holds, so there is no UI gap to plan, implement, or review: concluding it here
// saves a full multi-stage cycle (two model passes + a review vote) that can only ever end
// in a no-op apply for a source whose only possible outcome for a RESOLVED finding is
// "nothing to change."
//
// Deliberately conservative in the safe direction, matching staleness-fastpath:
//   - returns null (fall through to the existing harness-grounded model path, unchanged)
//     whenever the re-audit is INCONCLUSIVE -- app.py absent / no routes parsed (evidence.
//     routesScanned === 0), no parseable candidate paths on the task, the detector throws,
//     or ANY of the finding's named routes is STILL an unreferenced candidate (the finding
//     is live; only the model, reading the route's own docstring, can judge it). A false
//     "resolved" would skip a real gap; so we only short-circuit when the detector
//     PROVABLY finds none of the finding's routes still open.
function runUiVisibilityFastpath(task, attempt) {
  const { auditUiVisibility } = require('../ui-visibility-audit.js');
  const repoRoot = getConfig().repoRoot;
  if (!repoRoot) return null; // no repo to re-audit -- inconclusive, fall through
  const ctx = task.promptContext;
  const filedPaths = filedUiVisibilityCandidatePaths(ctx && ctx.evidenceText);
  if (filedPaths.length === 0) return null; // nothing parseable on the record -- fall through
  let current;
  try {
    current = auditUiVisibility({ repoRoot });
  } catch {
    return null; // detector blew up on unexpected content -- inconclusive, fall through
  }
  // Inconclusive guard: routesScanned === 0 means the detector found no @app.route at all
  // (app.py missing in this checkout / unreadable). An empty candidate list for that reason
  // is NOT "the finding is resolved" -- it means we could not check. Never claim a no-op on
  // a detector that scanned nothing.
  if (!current || !current.evidence || current.evidence.routesScanned === 0) return null;
  const stillOpen = filedPaths.filter((p) => (current.candidates || []).some((c) => c.path === p));
  if (stillOpen.length > 0) return null; // finding still live -- the model must judge it, unchanged path
  // Every route this finding named is now referenced (or gone) by the detector's own
  // re-scan: the "no dashboard caller" concern no longer holds deterministically.
  task.planResponse = 'Deterministic re-audit: re-running the ui_visibility_audit detector against the repo\u2019s CURRENT content finds none of the backend route(s) this finding named are still unreferenced by any frontend surface -- a real dashboard caller now exists (or the route was removed). There is no UI gap left to plan for.';
  recordPlan(attempt, { text: task.planResponse, attempts: 0 });
  appendHistoryEvent(task, 'plan-done', 'deterministic re-audit, no model call');
  if (ctx) { ctx.harnessHits = []; ctx.harnessFiles = []; }
  appendHistoryEvent(task, 'harness-search', 'deterministic re-audit, 0 hit(s)');
  task.implementResponse = `Determination: no actionable caller. Re-running the ui_visibility_audit detector against the current repo finds that none of the ${filedPaths.length} route(s) this finding named are still unreferenced by any scanned frontend source file -- each now has a real dashboard caller (or was removed). This is the detector's own "resolved" conclusion, not a model judgment, so there is no UI addition to make.`;
  recordImplement(attempt, { text: task.implementResponse, note: 'deterministic re-audit: finding resolved, no diff' });
  appendHistoryEvent(task, 'implement-done', 'deterministic re-audit: finding resolved, no diff');
  task.critiqueOutcome = 'no-issues';
  recordCritique(attempt, { outcome: 'no-issues' });
  appendHistoryEvent(task, 'critique-done', 'no-issues (deterministic re-audit, nothing for a critique pass to add)');
  concludeDraft(task);
  return { succeeded: true, blocked: false };
}

// Parses the route path(s) a ui_visibility_audit task was FILED for out of
// promptContext.evidenceText -- nextUiVisibilityAuditTask's own format is one
// "- <METHODS> <path> (app.py:<line>)" line per candidate. Returns the path tokens
// (e.g. ['/api/hardware/stats']), or [] when none are present.
function filedUiVisibilityCandidatePaths(evidenceText) {
  const text = String(evidenceText || '');
  const paths = [];
  const lineRe = /-\s*([A-Z]+(?:\s+[A-Z]+)*)\s+([^\s(]+)\s*\(\s*app\.py:\d+\s*\)/g;
  let m;
  while ((m = lineRe.exec(text))) {
    const p = (m[2] || '').trim();
    if (p.startsWith('/')) paths.push(p);
  }
  return paths;
}

// Module-private (not exported): the preliminary decompose gate for draftAdhocBranch.
// Returns true if the gate fired (the caller must stop -- the draft is already
// concluded with a decompose verdict), false to proceed to the next tier, or a draft
// verdict object the caller returns as it is (the check failed, or it needs the owner).
//
// PRELIMINARY DECOMPOSE CHECK (2026-09-02): one cheap model call, no tool loop, run
// BEFORE the write-agentic pass. A task that is genuinely 5 endpoints + a UI + tests
// wastes a full 35-turn agentic pass (and 2 retries) discovering that; catch it here
// instead. Only on a FRESH task -- a retry / re-scoped / already-decomposed task has
// specific feedback to act on and skips this. The decompose verdict flows straight to
// review -> coordinator exactly like a RESOLUTION: decompose from the agentic pass.
// Feature Forge's File button writes `promptContext.raisedFrom` as
// `feature-forge:<file-path>/<item-label>` (e.g. 'feature-forge:src/foo.js/FF-1'). A
// Feature Forge piece is already the output of a decomposition -- re-splitting it costs
// a cloud call plus a review round and lands nothing (the parent Grill pass already did
// the work). Skip the preliminary size check for these; the full agentic pass can still
// answer RESOLUTION: decompose if the work really is too big, only the preliminary cheap
// split is bypassed.
// Only a PIECE of an item ('feature-forge:<slug>/FF-4/4c') is already cut. An item is a request like any other and is size-checked
// (owner 2026-12-13): items are filed without a grill, so nothing has sized them.
function isFeatureForgePiece(task) {
  const raisedFrom = task?.promptContext?.raisedFrom;
  return typeof raisedFrom === 'string' && /^feature-forge:.+\/FF-\d+\/[^/]+$/.test(raisedFrom);
}

// The question in a size check's {"needs_owner": "..."} answer: the request cannot be cut without a product decision.
function ownerQuestion(response) {
  const found = String(response || '').match(/\{[\s\S]*\}/);
  if (!found) return '';
  try {
    const q = JSON.parse(found[0]).needs_owner;
    return typeof q === 'string' ? q.trim() : '';
  } catch { return ''; }
}



// Runs the split plugin's size check and keeps what the model answered. The plugin turns a failed call into "no split", so the failure is
// caught here: a request that could not be checked must wait, not be built uncut.
async function sizeCheck(task, ctx) {
  const seen = { failure: '', response: '' };
  const inner = ctx.resolvedLocalCall;
  const call = inner && (async (args) => {
    try {
      const result = await inner(args);
      seen.response = (result && result.response) || '';
      if (result && typeof result.response === 'string' && !result.response.trim()) seen.failure = 'the model answered nothing';
      return result;
    } catch (e) {
      seen.failure = e.message || String(e);
      throw e;
    }
  });
  const split = await ctx.maybeLocked(ctx.resolvedCallIsLocal !== false, () => runDecomposePassIfAvailable(task, { mode: 'preliminary', call }), 'decompose-check');
  return { split, ...seen };
}

// A split whose steps leave an acceptance line of the parent covered by no step is made again with that gap before review ever sees it (owner 2026-12-15,
// first-pass stage 1: 23 of the 28 explained split rejections of one week were coverage gaps, each a failed first attempt). It is the same check as review's
// splitCoversGate (src/split-covers.js, so it needs steps that say what they cover and ignores a request with a recorded decision) and the same limit as a
// rejected split (MAX_LOCAL_REJECT_RETRIES); the redo is asked the way a rejected split is (task._decomposeHint). A redo that gives no usable split keeps the
// split already made, so review stays the backstop. -> the split to use.
async function redoUncoveredSplit(task, ctx, split) {
  const { uncoveredBlockReason } = require('../split-covers.js');
  const { MAX_LOCAL_REJECT_RETRIES } = require('../reject-retry-check.js');
  let current = split;
  for (let n = 1; n <= MAX_LOCAL_REJECT_RETRIES; n += 1) {
    task.adhocResolution = 'decompose';
    task.subTaskProposals = current.subTasks;
    const gap = uncoveredBlockReason(task);
    if (!gap) return current;
    task._decomposeHint = ['A previous split of this task was rejected by review. Make a new split that fixes every reason:', `- ${gap}`].join('\n');
    const again = await sizeCheck(task, ctx);
    delete task._decomposeHint;
    if (again.failure || !again.split || again.split.subTasks.length < 2) return current;
    appendHistoryEvent(task, 'implement-started', `adhoc: split redone before review (${n}/${MAX_LOCAL_REJECT_RETRIES}): ${String(gap).slice(0, 200)}`);
    current = again.split;
  }
  return current;
}

const { noSplitReason } = require('./no-split-correction.js');
const { detectNoSplitDirective } = require('./no-split-directive.js');
const { foldDraftSplit, isVerificationOnlyPiece } = require('./tests-only-fold.js');

// Apply-point refusal for a "Do NOT split" task (the split block of runPreliminaryDecomposeGate). A split is never applied while the task text forbids one:
// the draft is refused, recorded in history with the directive's line, and the task goes to the lane whole. The refusals are counted from the task's own
// history (no new field); at MAX_LOCAL_REJECT_RETRIES the owner is asked through the existing needsClarification path. Nothing is rejected or archived.
const NO_SPLIT_REFUSAL_RE = /adhoc: decompose draft refused --/;

// -> { line } when the task text forbids a split, else null. A failure to read the text fails closed (treated as forbidden).
function decomposeDraftRefusal(task) {
  try {
    const directive = detectNoSplitDirective(task.promptContext?.rawText);
    return directive.forbidden ? { line: directive.line } : null;
  } catch {
    return { line: 'unknown' };
  }
}

// Records the refusal. -> false (build the task whole) or, at the limit, a needs-clarification verdict for the owner.
function refuseDecomposeDraft(task, { line }) {
  const { MAX_LOCAL_REJECT_RETRIES } = require('../reject-retry-check.js');
  const count = (task.history || []).filter((h) => h && NO_SPLIT_REFUSAL_RE.test(h.detail || '')).length + 1;
  appendHistoryEvent(task, 'implement-started', `adhoc: decompose draft refused -- Do NOT split at line ${line} (refusal ${count}/${MAX_LOCAL_REJECT_RETRIES})`);
  if (count < MAX_LOCAL_REJECT_RETRIES) return false;
  task.needsClarification = { reason: 'design-decision', openQuestions: 'The request says Do NOT split, but the size check keeps proposing a split. How should this be built?' };
  appendHistoryEvent(task, 'needs-clarification', 'the request says Do NOT split and the lane cannot do it whole');
  return { succeeded: true, blocked: false, needsClarification: true };
}

async function runPreliminaryDecomposeGate(task, ctx) {
  const preliminaryDecomposeEnabled = process.env.AGENT_MANAGER_PRELIMINARY_DECOMPOSE !== 'false';
  // Stamp the shape HERE (2026-12-03): shapeBlocksDecompose below reads task.shape, which used to be written only later inside the agentic pass
  // (local-agentic-write-draft.js), so on a fresh task the one-file rule never reached this gate and one-file tasks were split.
  stampTaskShape(task);
  // HUB1138-01: a confirmed-atomic leaf is skipped FIRST, before any other decision, and the skip is recorded on the task history so a wrong skip can be found later.
  if (isLeafTask(task)) {
    appendHistoryEvent(task, 'implement-started', `adhoc: preliminary size check skipped -- leaf-lock (${task.id})`);
    return false;
  }
  // A "Do NOT split" line in the task text is the person's own instruction to build it whole: skip the preliminary size check and record the skip, like leaf-lock.
  const noSplit = detectNoSplitDirective(task.promptContext?.rawText);
  if (noSplit.forbidden) {
    appendHistoryEvent(task, 'implement-started', `adhoc: preliminary size check skipped -- do-not-split (line ${noSplit.line})`);
    delete task.redoSplit;
    return false;
  }
  // A split that review rejected is redone once with the reviewers' reasons (reject-retry-check sets redoSplit), instead of building the
  // whole task just because it now carries a reject count. Consumed here: a later rejection sets it again, under the same retry limit.
  const redoSplit = task.redoSplit === true;
  delete task.redoSplit;
  const neverRejected = !task.localRejectCount
    && !(Array.isArray(task.priorRejectionFeedback) && task.priorRejectionFeedback.length)
    && task.adhocResolution !== 'decompose';
  const isFreshAdhoc = (redoSplit || neverRejected)
    && !task.rescopedFromDecompose
    && !task.autoDecomposeCount
    && !task.atomic // a file-decompose child IS the output of a decomposition -- re-splitting it loops
    && !isLeafTask(task) // a coordinator piece (promptContext.decomposedFrom) is a confirmed-atomic leaf -- never split it again here
    && !isFeatureForgePiece(task) // a piece of a Feature Forge item is already a decomposition leaf -- never split it again here
    && !shapeBlocksDecompose(task) // a one-file-fix (task-shape.js) is off the table for the preliminary split
    && !noSplitReason(task); // a person's newest correction says to build it whole or apply a named commit
  // A task that was rejected before (and is not being redone with review reasons) skips the size check. Record that skip once, so a human can see why no split happened.
  if (!isFreshAdhoc && !neverRejected && (task.localRejectCount || (Array.isArray(task.priorRejectionFeedback) && task.priorRejectionFeedback.length))) {
    appendHistoryEvent(task, 'implement-started', `adhoc: preliminary size check was skipped because the task was rejected before (${task.id})`);
  }
  if (preliminaryDecomposeEnabled && isFreshAdhoc) {
    const sizes = namedFileSizes([task.title, task.promptContext?.rawText, task.planResponse], { repoRoot: getConfig().repoRoot });
    if (sizes.large.length) {
      task._decomposeHint = [task._decomposeHint, 'Size facts from the repo for files this task names:', ...sizes.large.map((l) => `- ${l}`)].filter(Boolean).join('\n');
    }
    if (redoSplit) {
      const reasons = (Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : []).map((r) => `- ${r}`);
      task._decomposeHint = [task._decomposeHint, 'A previous split of this task was rejected by review. Make a new split that fixes every reason:', ...reasons]
        .filter(Boolean).join('\n');
    }
    // The plan's own UNITS block is the split when it is complete (plan-units.js). A redo goes to the model, which gets the review reasons.
    const units = redoSplit ? null : parsePlanUnits(task.planResponse, { title: task.title });
    let checked = units ? { split: { subTasks: units } } : await sizeCheck(task, ctx);
    const first = checked.split || checked.failure ? '' : ownerQuestion(checked.response);
    if (first && BUILD_CHOICE_RE.test(first)) {
      appendHistoryEvent(task, 'implement-started', 'adhoc: the size check asked how to build it -- asked once more to choose');
      task._mustChoose = first; // the split prompt then offers no question (agent-manager-hub-tasks)
      checked = await sizeCheck(task, ctx);
      delete task._mustChoose;
    }
    const { split } = checked;
    delete task._decomposeHint; // transient -- consumed by preliminaryPrompt above; never persist
    if (checked.failure) {
      if (redoSplit) task.redoSplit = true; // the redo has not happened yet
      appendHistoryEvent(task, 'implement-started', `adhoc: size check failed, not building uncut -- ${checked.failure}`);
      return { succeeded: false, reason: `size check failed: ${checked.failure}` };
    }
    const question = split ? '' : ownerQuestion(checked.response);
    if (question) {
      task.needsClarification = { reason: 'design-decision', openQuestions: question };
      appendHistoryEvent(task, 'needs-clarification', 'the size check cannot cut this request without a decision');
      return { succeeded: true, blocked: false, needsClarification: true };
    }
    // Tests-only pieces fold into the code piece they test BEFORE the split is counted (tests-only-fold.js, the same rule apply uses after review;
    // a second fold changes nothing). One code piece left: the split is dropped and the task is built whole, tests included. Two or more: the reviewer is shown the folded pieces.
    const folded = split ? foldDraftSplit(split.subTasks, isVerificationOnlyPiece) : null;
    const foldedToOne = !!folded && folded.dropped > 0 && folded.pieces.length < 2;
    if (foldedToOne) appendHistoryEvent(task, 'implement-started', 'split dropped: one code piece after folding its tests');
    const pieces = folded && folded.dropped > 0 && !foldedToOne ? folded.pieces : (split ? split.subTasks : []);
    if (!foldedToOne && split && pieces.length >= 2) {
      const refusal = decomposeDraftRefusal(task);
      if (refusal) return refuseDecomposeDraft(task, refusal);
      const finalSplit = await redoUncoveredSplit(task, ctx, { ...split, subTasks: pieces });
      appendHistoryEvent(task, 'implement-started', `adhoc: preliminary size check -> decompose (${finalSplit.subTasks.length} pieces${units ? ', from the plan units' : ''})`);
      task.adhocResolution = 'decompose';
      task.subTaskProposals = finalSplit.subTasks;
      task.rawDiff = '';
      task.implementResponse = `Preliminary size check: this task spans ${finalSplit.subTasks.length} independent pieces, so it was decomposed before any implementation attempt.\n\n${formatSubTaskProposalsForReview(finalSplit.subTasks)}`;
      concludeDraft(task);
      return true;
    }
    if (redoSplit) {
      appendHistoryEvent(task, 'implement-started', 'adhoc: redo of the rejected split produced no split -- building the whole task');
    }
  }
  return false;
}

async function draftAdhocBranch(task, {
  maybeLocked, recordModelCall, attempt, resolvedLocalCall, resolvedCallIsLocal,
  draftAdhocViaLocalAgenticWriteFn,
}) {
  // Shared per-call context for the module-private tier helpers above -- assembled
  // once so each extracted tier runs against the same lock wrapper / resolved call
  // (and, when the later tiers are extracted too, the same injected tier fns).
  const ctx = {
    maybeLocked, recordModelCall, attempt, resolvedLocalCall, resolvedCallIsLocal,
    draftAdhocViaLocalAgenticWriteFn,
  };
  // Preliminary decompose gate: if it fired the draft is already concluded and
  // returned as a decompose verdict -- stop here.
  const gate = await runPreliminaryDecomposeGate(task, ctx);
  if (gate) {
    return gate === true ? { succeeded: true, blocked: false } : gate;
  }

  // Single LOCAL pass: local-agentic-write, multi-turn with real edit/write/run_bash in
  // an isolated worktree (this is what the deleted Claude adhoc-agentic-draft.js used to
  // do). Returns a terminal draftTask-shaped verdict (implemented / blocked /
  // needs-clarification) -- if it can't do the task it BLOCKS for a human. No Claude
  // fallback. Unconditionally lock-wrapped (always local).
  //
  // 2026-09-06, Grimmethy: this used to be a 3-tier escalation (cheap harness-search ->
  // read-only local-agentic -> this write-capable pass), added 2026-09-01 on the theory
  // that trying cheap tiers first would save time and that a read-only tier ahead of
  // write access was a meaningful safety gate. Real production history disproved both:
  // across 81 real adhoc tasks with a determinable winner, tier1 won 6% of the time and
  // tier2 won 5% -- the write tier won 89% regardless. Measured tier durations (tier1
  // avg 138.6s, tier2 avg 198.3s, tier3 avg 247.2s) meant the ~94% of tasks that declined
  // tier 1 paid its full cost for nothing, and expected-value math across the sample
  // showed starting every task at this tier directly saves ~55% of total drafting time
  // vs. the 3-tier cascade. A safety audit before removing tier 2's read-only gate found
  // zero real incidents of this tier's write access producing a bad edit that a cheaper
  // read-only pass would have caught (28 live tier-3 tasks' history checked for revert/
  // bad-edit signals -- zero hits, every decline was the model correctly refusing rather
  // than writing something wrong; only 2 revert commits exist in this repo's entire git
  // history and neither involves the adhoc ladder at all).
  //
  // Bracketed with an 'implement-started' checkpoint: this is a multi-turn agentic pass
  // that routinely runs for many minutes, so without it a task killed mid-draft shows
  // only '... -> plan-done' and the Pipeline History looks cut short. With main()'s
  // persist hook this lands on disk the moment it fires, so the log shows exactly how
  // far the draft got. (2026-08-31, Grimmethy: "the task log gets cut short" -- observed
  // on a stubborn brain-dump adhoc looping in this pass.)

  // Local write-agentic. Returns the same verdict shape the Claude tier did
  // (succeeded/blocked/blockedReason/needsClarification); a non-succeeded result is a
  // genuine infra error (retry), everything else is terminal.
  appendHistoryEvent(task, 'implement-started', 'adhoc: local-agentic-write (multi-turn edit/write/run_bash in a worktree -- can take many minutes)');
  // Transient -- buildWriteAgenticPrompt reads it synchronously at the top of
  // draftAdhocViaLocalAgenticWrite; delete it right after so it is never persisted on the
  // task (same pattern as runPlanPass's task._seedPlan).
  if (typeof task.orientNotes === 'string' && task.orientNotes.trim()) {
    // The pre-plan orient pass (component 3) already mapped this task -- feed its report
    // in so this pass starts from confirmed findings instead of a blind re-grep.
    task._priorInvestigation = `Pre-plan orientation report (read-only pass, before the plan):\n\n${task.orientNotes.trim()}`;
  } else if (task.planWasGrounded && process.env.AGENT_MANAGER_ADHOC_PLAN_GROUNDING !== 'false') {
    // No agentic exploration ran, but the plan pass built deterministic grounding. Rebuild
    // it (cheap, no LLM) so this pass starts from verified file content instead of a blind re-grep.
    try {
      const g = buildPlanGrounding(task);
      if (g) {
        task._priorInvestigation = `Deterministic grep grounding (no agentic exploration was run -- verify anything not shown):\n\n${g.text}`;
        task.generationGroundingText = g.text;
        task.generationGroundingSource = (Array.isArray(g.anchorPaths) && g.anchorPaths.length) ? g.anchorPaths.join(', ') : 'plan-grounding';
      }
    } catch { /* non-fatal */ }
  }
  // PRE-FILTER FACT-CHECK: run the same deterministic fact-checker review-task.js uses
  // (checkDraft) against the text this pass is about to act on -- task.title +
  // promptContext.rawText + the blind plan (exactly the "ask" text
  // buildWriteAgenticPrompt assembles -- see local-agentic-write-draft.js) -- and stash
  // the resulting flags on task.preFilterFlags as an array of { type, detail } entries,
  // so the write-agentic prompt can warn the drafter up front about, e.g., files the
  // task claims that do not exist (missing-file / fabricated-commit-reference) instead
  // of only discovering it mid-loop. Best-effort: any failure (no repoRoot, fact-checker
  // throwing on an odd shape) leaves task.preFilterFlags untouched and this pass proceeds
  // exactly as before -- same non-fatal posture as the plan-grounding rebuild above.
  try {
    const fcText = [task && task.title,
      (task && task.promptContext && task.promptContext.rawText) || '',
      (task && (task.planResponse || task.lastGoodPlan))]
      .filter((s) => typeof s === 'string' && s.trim()).join('\n\n');
    if (fcText.trim()) {
      let fcRepoRoot;
      let fcExtraRoots = [];
      try {
        const cfg = getConfig();
        fcRepoRoot = cfg.repoRoot;
        fcExtraRoots = Array.isArray(cfg.grepAllowedDirs) ? cfg.grepAllowedDirs : [];
      } catch { /* fall through with whatever we have -- checkDraft tolerates it */ }
      const factCheck = checkDraft(fcText, fcRepoRoot, undefined, fcExtraRoots);
      // checkDraft returns { flags: [{ type, detail }, ...], ... } -- attach exactly the
      // flags array (guaranteed to be an array even when empty) per the pre-filter contract.
      task.preFilterFlags = Array.isArray(factCheck && factCheck.flags) ? factCheck.flags : [];
      // Durable copy on this attempt's record (draft-attempt-record.js): task.preFilterFlags
      // is overwritten on every run, so a blocked task's fact-check verdict would otherwise
      // vanish. recordFactCheck tolerates an undefined attempt and keeps the record's [] default.
      recordFactCheck(attempt, factCheckRecordInput(factCheck));
    }
  } catch (err) {
    console.warn('[local-draft] pre-filter fact-check failed (non-fatal):', err?.message ?? err);
  }
  const agenticResult = await maybeLocked(true, () => draftAdhocViaLocalAgenticWriteFn(task, { recordModelCall }), 'local-agentic-write');
  delete task._priorInvestigation;
  recordTier(attempt, {
    tier: 'local-agentic-write',
    resolution: agenticResult.resolution || task.adhocResolution,
    blocked: agenticResult.blocked,
    reason: agenticResult.reason || agenticResult.blockedReason,
    response: agenticResult.response,
    rawDiff: agenticResult.capturedDiff || (agenticResult.blocked ? undefined : task.rawDiff),
    turnsUsed: agenticResult.turnsUsed,
    toolCallLog: agenticResult.toolCallLog,
  });
  appendTierWorkLog(task, { tier: 'local-agentic-write', turnsUsed: agenticResult.turnsUsed, toolCallLog: agenticResult.toolCallLog, finalMessage: agenticResult.response });
  if (!agenticResult.succeeded) {
    return { succeeded: false, reason: agenticResult.reason };
  }
  if (agenticResult.blocked) {
    appendHistoryEvent(task, 'blocked', agenticResult.blockedReason);
    return { succeeded: true, blocked: true, blockedReason: agenticResult.blockedReason };
  }
  // 2026-08-24 (RESOLUTION: needs-human-decision, adhoc-agentic-draft.js): a real
  // open product/design question, not a diff or a sub-task list -- nothing here for
  // an automatic reviewer to verify against real repo state, so this skips review-
  // task.js/apply-task.js entirely and goes straight to queue/needs-clarification/
  // (local-worker.sh's own move-destination branch) for a human to actually answer.
  // Reuses `needsClarification`'s FIELD NAME (not path_prefetch_resolve's specific
  // shape) so the dashboard's existing "does this task have needsClarification"
  // check and Discuss button pick it up; `reason: 'design-decision'` is what
  // distinguishes this from path_prefetch's own ambiguous/no-match held tasks (see
  // python/dashboard/app.py's api_discuss_end, which branches on this exact field).
  // NB by the time execution reaches here, `BLOCKER-TYPE: budget-exhausted` and
  // `BLOCKER-TYPE: infra-error` have already been intercepted as retryable blocks in
  // resolveAgenticDraft (agentic-draft-common.js) -- the only thing that still arrives as
  // needsClarification is a genuine `BLOCKER-TYPE: design-question` (or an untagged real
  // open question), so the hardcoded reason:'design-decision' is now accurate.
  if (agenticResult.needsClarification) {
    // 2026-08-24 (Grimmethy: multiple-choice shortcut) -- options is undefined
    // (never a key at all, not even null) when the model didn't offer a clean
    // 2+ option OPTIONS block, so the dashboard's existing `nc.options` check
    // stays a plain truthy test either way.
    const options = parseClarificationOptions(task.implementResponse);
    task.needsClarification = {
      reason: 'design-decision', openQuestions: task.implementResponse,
      ...(options ? { options } : {}),
    };
    appendHistoryEvent(task, 'implement-done', `agentic, ${(task.implementResponse || '').length} chars, resolution=${task.adhocResolution}${turnsNote(task)}`);
    appendHistoryEvent(task, 'needs-clarification', clarificationHistoryDetail(task.implementResponse));
    return { succeeded: true, blocked: false, needsClarification: true };
  }
  appendHistoryEvent(task, 'implement-done', `agentic, ${(task.implementResponse || '').length} chars, resolution=${task.adhocResolution}${turnsNote(task)}`);
  concludeDraft(task);
  return { succeeded: true, blocked: false };
}

async function draftResearchBranch(task, { recordModelCall, draftResearchImplementFn, attempt }) {
  // research_task has no local implementation -- WebSearch/WebFetch are Claude-only. It
  // runs only when explicitly opted onto Claude AND a token is set AND Claude isn't
  // paused; otherwise it blocks cleanly for a human (draftTask hoists the same check
  // ahead of the plan pass, this is defence-in-depth).
  const claudeStatus = researchClaudeStatus(task);
  if (!claudeStatus.ok) {
    appendHistoryEvent(task, 'blocked', claudeStatus.reason);
    return { succeeded: true, blocked: true, blockedReason: claudeStatus.reason };
  }
  appendHistoryEvent(task, 'implement-started', 'agentic research (WebSearch/WebFetch, multi-turn -- can take minutes)');
  const researchResult = await draftResearchImplementFn(task, { recordModelCall });
  if (!researchResult.succeeded) {
    return { succeeded: false, reason: researchResult.reason };
  }
  if (researchResult.blocked) {
    recordTier(attempt, { tier: 'agentic-research', blocked: true, reason: researchResult.blockedReason });
    appendHistoryEvent(task, 'blocked', researchResult.blockedReason);
    return { succeeded: true, blocked: true, blockedReason: researchResult.blockedReason };
  }
  recordTier(attempt, { tier: 'agentic-research', resolution: 'implemented', response: task.implementResponse });
  appendHistoryEvent(task, 'implement-done', `agentic research, ${(task.implementResponse || '').length} chars`);
  concludeDraft(task);
  return { succeeded: true, blocked: false };
}

// Gate lane resolver (step 1 of 3, additive -- nothing calls this yet). Returns the model
// and lane id for the lane drafting `task`. `model` is null when no model can be resolved,
// which tells the gate to fall back to running the check (the old behavior).
function resolveGateLane(task, ctx) {
  const c = ctx || {};
  let model = null;
  if (typeof c.resolvedLabel === 'string' && c.resolvedLabel) model = c.resolvedLabel;
  else if (typeof c.model === 'string' && c.model) model = c.model;
  let laneId;
  if (typeof c.laneId === 'string' && c.laneId) laneId = c.laneId;
  else laneId = task && task.lane; // fallback: ctx.laneId absent, use the task's lane label
  return { model, laneId };
}

module.exports = {
  resolveDraftContext,
  resolveGateLane,
  PER_CALL_LOCKED_PASSES,
  runStalenessFastpath,
  runPreliminaryDecomposeGate,
  decomposeDraftRefusal,
  refuseDecomposeDraft,
  draftAdhocBranch,
  draftResearchBranch,
  runUiVisibilityFastpath,
  turnsNote,
};
