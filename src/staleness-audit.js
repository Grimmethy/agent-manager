'use strict';

// Staleness audit: the per-task counterpart to pipeline-self-audit.js's per-CLUSTER
// detector (Grimmethy, 2026-08-22, "Build [this] now" -- see queue/blocked/
// adhoc-build-a-staleness-audit-... for the full spec this implements). Finds individual
// queue/blocked/ or queue/needs-clarification/ tasks whose underlying premise is likely
// no longer worth chasing -- either it's sat untouched past a staleness threshold, or it
// was rejected for fabrication/hallucination repeatedly -- and, for each one, files a real
// task asking the harness-grounded local model to recheck whether the concern still holds
// against CURRENT repo state (see task-sources.js's nextStalenessAuditTask() for how this
// module's pure functions get called, and local-draft.js's own 'staleness_audit' branch
// for the harness-grounded plan/implement pass that does the actual rechecking).
//
// Deliberately mirrors pipeline-self-audit.js's own shape (deterministic filter here, no
// model call; the real judgment call -- "is this still true" -- happens later, in the
// filed task's own harness-grounded draft pass, same division of labor pipeline_self_audit
// already uses) -- but the unit here is ONE TASK, not a cluster of >=5 sharing a failure
// signature, since staleness is a per-task property (age, its own rejection history) that
// clustering would only obscure.
//
// This module ONLY detects and describes -- it never touches queue/ files itself. The
// filed task's own implement pass produces a real recommendation ('archive' or 'worth a
// fresh investigation') which, once it clears an independent review vote, DOES have a
// real automatic effect (2026-08-23, Grimmethy: "We need to remove the human part of that
// step" -- see staleness-auto-archive.js for the actual archiving mechanism and its
// safety scoping; this module still never performs that action itself).

const path = require('path');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { REASON_CATEGORIES } = require('./blocked-task-classifiers.js');
const { extractFilePaths, resolveAgainstRepo } = require('./fact-checker.js');
const { isStaleByAge, isFabricationRepeat, hasExhaustedRetries, alreadyImplementedSignal, invalidPremiseSignal, isDecomposeLoop, candidateFilePaths, distinctivePhrases, extractCreatedSymbols, lastActivityTs, stalenessThresholdMs, symbolDefinedInRepo, envDays, FABRICATION_KEYWORDS, GIT_LOG_TIMEOUT_MS, CREATE_VERB_RE, DEFAULT_STALENESS_THRESHOLD_DAYS, GENERATED_DOC_RE, MS_PER_DAY, NON_PROGRESS_STAGES, TITLE_PREFIX_RE } = require('./staleness-audit-signals.js');
const { normalizeTaskTokens, dupSimilarityThreshold, bdLineage, buildDupIndex, findDuplicateTask } = require('./staleness-audit-dedup.js');
const { resolveGroundingRef, resolveAtRef } = require('./stacked-grounding.js');
const { actOnStaleness } = require('./staleness-flag-action.js');

// Lowered from 14 (2026-08-23, Grimmethy: "Yes, lower the default" -- after confirming
// live that the first real candidate, adhoc-brain-dump-bd-1786742554232, had been
// genuinely dead since 2026-08-14 with zero real developments, yet its CORRECTED age
// (lastActivityTs's own exhausted-spam fix, same commit range) was only ~9 days --
// still under the old 14-day threshold. 7 days catches that case with margin while
// staying well clear of a task still in normal active back-and-forth.
const DEFAULT_COOLDOWN_DAYS = 21; // re-eligible after this long even if already reported once -- a
// human who leaves a flagged task blocked (rather than archiving it) hasn't resolved it,
// so this should surface again eventually rather than being suppressed forever, unlike
// pipeline_self_audit's own coverage (a systemic-bug report that's either fixed or not,
// with no "still relevant, just not actioned yet" middle state a single stale task has).
function cooldownMs() {
  return envDays('AGENT_MANAGER_STALENESS_COOLDOWN_DAYS', DEFAULT_COOLDOWN_DAYS) * MS_PER_DAY;
}

// Stages that mean "retries stopped happening," not "something happened" -- excluded
// from lastActivityTs below. Found live 2026-08-23 (Grimmethy: "analyze the staleness
// criteria to make sure it recognizes tasks like that as stale"): the very first real
// staleness_audit candidate (adhoc-brain-dump-bd-1786742554232, "agent manager is doing
// project searches...") has 2,756 near-identical 'exhausted' entries, fired roughly every
// 30s for 25 hours straight (2026-08-16T20:32 to 2026-08-17T21:38) by a since-fixed
// reject-retry-check.js bug (see that file's own `alreadyStamped` guard comment -- it no
// longer re-stamps a task that's already exhausted, but existing tasks from before that
// fix still carry the old spam in their history). Blindly taking max(history[].at) read
// this task as "5 days old" (the last spam ping) when its real last substantive activity
// was 2026-08-14 -- 9 days old, and its underlying concern hasn't moved since. A retry
// storm should make a task look MORE stuck, never fresher; 'exhausted' is explicitly a
// "no further attempts will happen" marker, the opposite of progress, so it can never be
// the most recent signal used to judge how stale something is.
// The last real forward-progress timestamp for a task -- history[]'s own last entry NOT
// in NON_PROGRESS_STAGES above (whatever real stage it's in: blocked, needs-clarification,
// a retry's plan-done, etc.), NOT createdAt, so a task that's old but still actively
// retrying doesn't count as stale. Falls back to createdAt only when history is missing/
// empty, or every entry is a non-progress marker (a task that NEVER did anything but
// exhaust retries) -- logged nowhere specifically, but both cases are unusual enough that
// treating it as "last touched at creation" is the safe, conservative read.
// priorRejectionFeedback may be a string or an array of strings (see prompts.js's own
// priorRejectionBlock() handling of the same field) -- normalized to one lowercase blob
// alongside blockedReason so a single keyword scan covers both.
// Third criterion, added 2026-08-23 (Grimmethy: "we very likely have other adhoc tasks
// that are just stuck" -- confirmed live: 167 of 213 real blocked tasks, 78%, already
// carry this marker) -- reject-retry-check.js stamps 'exhausted' on a task once it's
// used up its MAX_LOCAL_REJECT_RETRIES (2) automatic review-rejection retries; from
// that point on, NOTHING in this pipeline will ever touch it again on its own,
// regardless of how young it is. Age and fabrication-repeat both needed real time (or a
// specific rejection reason) to accumulate before catching a task -- this catches the
// pipeline's own explicit "I have given up on this automatically" signal the instant it
// fires, closing the exact backlog gap a fresh 7-day-old task with genuinely no future
// would otherwise sit in, uncaught, for up to a week.
// Real file paths a task's own text mentions -- reuses fact-checker.js's own extraction
// (same PATH_EXT_RE regex checkFilePaths already runs at review time) rather than a
// second, possibly-inconsistent implementation. Pulls from every place a task's own
// concern is described in free text: the original request, the title, the reason it got
// blocked, and any accumulated rejection feedback.
// Generated / append-only docs that virtually every task "names" and that the triage
// batch commits touch constantly -- a commit to one is not evidence anything was resolved.
// Fourth criterion, added 2026-08-23 (Grimmethy: "What really makes a task stale is if
// it's already been completed or redundant in some way. How do we check for that?") --
// the other three criteria are all proxies for "the pipeline gave up trying," not the
// actual thing that matters: has the concern this task describes already been addressed
// by OTHER work since. This is the one deterministic, git-based signal for that: if a
// real file this task's own text names was genuinely committed to AFTER the task was
// filed, that's strong evidence something already touched the area it's about,
// independent of age/retries/fabrication (the young-and-already-resolved case none of
// the other three would ever catch). Deliberately still just a SIGNAL, not a verdict --
// the actual "is this really resolved" judgment stays with the filed task's own
// harness-grounded premise-recheck pass (real current file content, not just "was it
// committed"), same division of labor as every other criterion here.
//
// Needs real repo access (git log), unlike the other three pure-JSON criteria -- takes
// repoRoot explicitly rather than reading getConfig() itself, so this file stays fully
// testable without a real repo unless a caller actually wants this check. Best-effort:
// any git failure (not a real repo, a file genuinely untracked, git itself unavailable)
// is non-fatal, same philosophy every other git call in this pipeline already follows --
// returns {touched: false, files: []} rather than throwing.
function prefileGraceDays() {
  return envDays('AGENT_MANAGER_STALENESS_PREFILE_GRACE_DAYS', 21);
}

// Default behavior unchanged: commits to a named file STRICTLY AFTER the task was created
// -> `possibly-resolved`. Options (2026-09-03), used only by alreadyImplementedSignal:
//   graceDays      -- also look back this many days before createdAt
//   strictlyBefore -- ...and ONLY the window [createdAt - graceDays, createdAt), so it
//                     never overlaps the default `possibly-resolved` window.
function findFilesTouchedSince(repoRoot, task, { graceDays = 0, strictlyBefore = false } = {}) {
  const createdAtIso = task.createdAt;
  if (!repoRoot || !createdAtIso || Number.isNaN(Date.parse(createdAtIso))) {
    return { touched: false, files: [] };
  }
  const createdMs = Date.parse(createdAtIso);
  const sinceIso = new Date(createdMs - graceDays * MS_PER_DAY).toISOString();
  const range = strictlyBefore
    ? [`--since=${sinceIso}`, `--until=${createdAtIso}`]
    : [`--since=${graceDays > 0 ? sinceIso : createdAtIso}`];

  const claimedPaths = candidateFilePaths(task);
  const touchedFiles = [];
  const commits = [];
  for (const claimed of claimedPaths) {
    const resolved = resolveAgainstRepo(repoRoot, claimed);
    if (!resolved) continue; // not a real file in this repo -- nothing to check against
    const relPath = path.relative(repoRoot, resolved);
    try {
      const out = execFileSync(
        'git', ['log', ...range, '--pretty=%h %s', '-1', '--', relPath],
        { cwd: repoRoot, encoding: 'utf8', timeout: GIT_LOG_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      if (out.trim()) {
        touchedFiles.push(relPath);
        commits.push(`${relPath}: ${out.trim()}`);
      }
    } catch (e) {
      // best-effort -- one file's git error must not abort checking the rest
    }
  }
  return { touched: touchedFiles.length > 0, files: touchedFiles, commits };
}

// --- "the thing this task asks to CREATE already exists" -----------------------------
// The other criteria are proxies for "the pipeline gave up." This is the direct check for
// "there is nothing left to do." Extract identifiers the task's own text pairs with a
// create/add verb (`create \`X.js\``, "add a function `fooBar`", "new module `y`"), then
// see whether that file already exists or that symbol is already defined in the repo.
const BACKTICK_IDENT_RE = /`([A-Za-z_][A-Za-z0-9_]{2,})`/g;

// Distinctive 2-3 word phrases from the task's title/first line -- what the task is
// actually ABOUT, e.g. "FIFO ticket lock", "per-attempt record". Drops the
// `<project> > <area> :` prefix; the n-gram extraction itself is shared with
// side-finding-sweep.js's dedup via text-similarity.js's own distinctivePhrases().
// Returns { strong, strongEvidence[], phraseHits[] }.
//   strong: the task asks to CREATE a file/symbol that ALREADY EXISTS -- near-certain
//           "nothing to do", zero-false-positive by construction. -> high confidence.
//   phraseHits: a distinctive phrase from the task's own first line appears verbatim in a
//           file the task itself names. NOT a standalone flag reason (too noisy -- a
//           comment can just quote the task); only ever attached as extra context for the
//           medium-confidence vote to weigh, alongside another real candidate signal.
// The inverse: the task is concrete about file paths and NONE of them resolve to a real
// file. "The premise contradicts the codebase." Only fires when there is at least one
// named path and every one is absent -- otherwise silent (a task naming zero paths, or a
// mix, is not evidence of an invalid premise).
//
// 2026-09-07, Grimmethy (live-caught via the assign-task investigation: a file-decompose
// move task -- "Create python/dashboard/static/js/analytics-and-discovery.js... move
// these 29 function declarations OUT of python/dashboard/templates/index.html" -- kept
// getting flagged invalid-premise/retire, disposition high-confidence, purely because
// its create target legitimately doesn't exist yet: candidateFilePaths()'s underlying
// extractFilePaths() (fact-checker.js) only matches js/jsx/ts/tsx/py/json/md/csv
// extensions, so the task's OTHER named file (index.html, which very much exists) was
// never even a candidate, leaving the create target as the ONLY named path and
// "1 missing out of 1 named" trivially satisfied the "every named path is absent"
// condition. This is the exact "a create target correctly resolving as missing is
// normal, not fabrication" distinction fact-checker.js's own alreadyImplementedSignal-
// adjacent comment already documents (2026-08-20, a Group-B create-target false
// positive) -- that lesson just never propagated to this second, independent
// implementation. file-decompose-to-hub.js/file-decompose-plan-pass.js/local-draft.js/
// review-task.js already share one canonical field name for "this task's own declared
// creation target" (promptContext.newFile) -- excluding it here, the same way an
// already-known create target is excluded elsewhere, closes the false positive without
// weakening the check for every task that doesn't set it.
// --- duplicate detection -----------------------------------------------------------
// normalizeTokens/jaccardSimilarity extracted to text-similarity.js (2026-09-05) so
// side-finding-sweep.js's own duplicate-finding check can reuse the identical primitives
// instead of a third near-duplicate copy.
const { normalizeTokens, jaccardSimilarity: jaccard, STOPWORDS: DUP_STOPWORDS, distinctivePhrases: sharedDistinctivePhrases } = require('./text-similarity.js');

// corpus: [{ id, state, ... }] -- every OTHER task (queue + recent done). Returns the
// best match above threshold, or null. Excludes the brain-dump-sort task that SPAWNED
// this one (same bd-<id> lineage) and any *_sort / *_outline task -- those legitimately
// share almost all their text with the task they produced; that is not duplication.
// Every draft attempt chose to decompose and the task is exhausted -- the pipeline didn't
// fail to BUILD it, it failed to BREAK IT DOWN. A distinct disposition from retries-
// exhausted (a re-scope, not an archive candidate).
// One entry per task that survives ANY condition -- reasons records which one(s) fired
// (a task can be old AND a repeat fabricator AND possibly-resolved) so the filed task's
// own text can be specific about why it was flagged, rather than a generic "this looked
// stale." opts.repoRoot is optional and opt-in: when omitted (every existing test, and
// any caller that doesn't have/want real git access), the possibly-resolved check is
// skipped entirely -- this file stays fully testable with zero git dependency unless a
// caller actually asks for it.
// Sources that produce a REPORT about another task rather than a standalone code claim
// -- 2026-08-24, Grimmethy: "Why is worker-1 doing drafting tasks when there are tasks in
// pending?" led to finding a real staleness_audit task auditing ANOTHER staleness_audit
// task live in drafting/. Mechanism: a staleness_audit task's own evidenceText
// necessarily quotes real repo file paths (describing the ORIGINAL flagged task it's
// about), so findFilesTouchedSince's git-log check false-positives on those quoted
// paths, flagging the audit itself as 'possibly-resolved' -- but "is this report still
// relevant" is a meaningless question for a source whose entire output IS a verdict
// about a DIFFERENT task, not a code claim later commits could resolve (unlike
// observability_review/performance_review, whose findings genuinely can become moot --
// see staleness-fastpath.js's own deterministic recheck for exactly that case). Excluded
// entirely from candidacy rather than merely handled, since there is no real question
// here to answer, deterministically or otherwise.
const SELF_AUDIT_SOURCES = new Set(['staleness_audit', 'pipeline_self_audit']);

// Event-driven trigger: wakes on audit completion when an 'already-implemented' signal
// fires with high confidence (the only signal staleness-flag-action.js acts on). The
// trigger is an EventEmitter so callers can subscribe once (e.g. the watchdog loop in
// adhoc-staleness-flag.js) and the audit itself stays pure -- no side effects inside
// findStalenessCandidates, just data. The listener is registered lazily via
// wireStalenessFlagAction() so requiring this module never activates the action module
// (which writes to closures.jsonl) unless a caller explicitly opts in.
//
// Emits: { type: 'staleness-already-implemented', auditResult: { signal, confidence, evidenceLine, evidence, disposition, taskId } }
// Only fires when reasons includes 'already-implemented-strong' (the deterministic high-confidence path).
// 'invalid-premise', low-confidence, and medium-confidence signals are explicitly skipped
// here -- staleness-flag-action.js's own decide() would reject them anyway, but emitting
// nothing avoids the unnecessary work entirely.
const auditEmitter = new EventEmitter();
auditEmitter.setMaxListeners(50);

function wireStalenessFlagAction() {
  auditEmitter.on('staleness-already-implemented', (payload) => {
    try {
      const result = actOnStaleness(payload.auditResult);
      if (result && result.closed) {
        // 2026-09-03, Grimmethy: "We need to remove the human part of that step" -- the
        // action module wrote a parked row; the caller (adhoc-staleness-flag.js) should
        // move the task to archived. The event itself is fire-and-forget: the audit
        // module has no access to queue/ files and must not.
      }
    } catch (e) {
      // The action module is best-effort: closures.jsonl writes can fail without
      // affecting the audit's correctness. Log and continue.
      console.error(`[staleness-audit] staleness-flag-action failed for ${payload.auditResult.taskId || 'unknown'}: ${e && e.message}`);
    }
  });
}

function emitAlreadyImplemented(candidate) {
  const { task, reasons, evidence, disposition } = candidate;
  // Only fire for the high-confidence 'already-implemented-strong' path. 'invalid-premise'
  // and low-confidence signals are explicitly skipped here -- the trigger is event-driven
  // (wake on audit completion) and only reacts to the deterministic high-confidence case.
  if (!reasons || !reasons.includes('already-implemented-strong')) return;
  const evidenceLine = Array.isArray(evidence) && evidence[0] ? evidence[0] : '';
  const auditResult = {
    signal: 'already-implemented',
    confidence: 'high',
    evidenceLine,
    evidence: Array.isArray(evidence) ? evidence.slice() : [],
    disposition: disposition || 'retire',
    taskId: task.id,
  };
  auditEmitter.emit('staleness-already-implemented', { auditResult });
}

// (repoRoot, task, cache) -> (claimedPath) => boolean, or null when the task is not stacked / its branch is not on origin. The branch lookup
// (a fetch) is cached per branch for the sweep: many children of one hub share it.
function stackedExistsAtRef(repoRoot, task, cache) {
  const branch = task && task.stacked && task.stacked.branch;
  if (!branch) return null;
  if (!cache.has(branch)) {
    let ref = null;
    try { ref = resolveGroundingRef(task, repoRoot); } catch { ref = null; }
    cache.set(branch, ref);
  }
  const ref = cache.get(branch);
  return ref ? (p) => !!resolveAtRef(repoRoot, ref, p) : null;
}

function findStalenessCandidates(tasks, coverage = {}, now = Date.now(), { repoRoot, corpusTasks } = {}) {
  // One prefix-filter index per pass, so duplicate lookups don't rebuild it per task.
  const dupIndex = corpusTasks ? buildDupIndex(corpusTasks) : null;
  const stackedRefCache = new Map();
  const threshold = stalenessThresholdMs();
  const cooldown = cooldownMs();
  const candidates = [];
  for (const task of tasks) {
    if (!task || !task.id) continue;
    if (SELF_AUDIT_SOURCES.has(task.source)) continue;
    const reasons = [];
    const evidence = [];
    if (isStaleByAge(task, now, threshold)) reasons.push('stale-age');
    if (isFabricationRepeat(task)) reasons.push('fabrication-repeat');
    if (hasExhaustedRetries(task)) reasons.push('retries-exhausted');
    if (isDecomposeLoop(task)) reasons.push('decompose-loop');

    let touchedFiles = [];
    // A stacked task's real files live on its chain branch (null for every other task -- their behavior is unchanged).
    const existsAtRef = repoRoot ? stackedExistsAtRef(repoRoot, task, stackedRefCache) : null;
    if (repoRoot) {
      const gitCheck = findFilesTouchedSince(repoRoot, task);
      if (gitCheck.touched) {
        reasons.push('possibly-resolved');
        touchedFiles = gitCheck.files;
      }
      const impl = alreadyImplementedSignal(repoRoot, task, existsAtRef);
      if (impl.strong) { reasons.push('already-implemented-strong'); evidence.push(...impl.strongEvidence); }
      if (impl.phraseHits.length > 0 && reasons.length > 0) {
        // only meaningful alongside another real signal -- attach as vote context, not a reason
        evidence.push(...impl.phraseHits);
      }
      // Event-driven trigger: wake the staleness-flag-action module on audit completion
      // when this task has the high-confidence 'already-implemented' signal. Only fires
      // for 'already-implemented-strong' (deterministic, confidence >= 0.8 by construction);
      // 'invalid-premise' and low-confidence results are explicitly skipped here.
      if (impl.strong) {
        emitAlreadyImplemented({ task, reasons, evidence, disposition: 'retire' });
      }
      const bad = invalidPremiseSignal(repoRoot, task, existsAtRef);
      if (bad.hit) { reasons.push('invalid-premise'); evidence.push(...bad.evidence); }
    }

    const dup = corpusTasks ? findDuplicateTask(task, corpusTasks, { index: dupIndex }) : null;
    if (dup) {
      reasons.push('duplicate-of');
      evidence.push(`~${Math.round(dup.sim * 100)}% token overlap with ${dup.id}${dup.state ? ` (${dup.state})` : ''}`);
    }

    if (reasons.length === 0) continue;

    const covered = coverage[task.id];
    if (covered && covered.reportedAt) {
      const reportedMs = Date.parse(covered.reportedAt);
      if (Number.isFinite(reportedMs) && now - reportedMs < cooldown) continue;
    }

    candidates.push({ task, reasons, evidence, duplicateOf: dup, lastActivityTs: lastActivityTs(task), touchedFiles });
  }
  // Oldest last-activity first -- the longest-neglected task is the most overdue for a
  // human's attention, same "most-evidenced first" intent pipeline-self-audit.js's own
  // cluster sort has, just keyed on age instead of cluster size.
  candidates.sort((a, b) => (a.lastActivityTs || 0) - (b.lastActivityTs || 0));
  return candidates;
}

function formatAgeDays(ms) {
  return Math.floor(ms / MS_PER_DAY);
}

// Neither the plan pass nor the harness-fetch step has any access to queue/ (gitignored,
// not part of what a repo grep/read can ever see -- same constraint buildAuditRawText's
// own header documents for pipeline-self-audit.js) -- every piece of evidence about the
// ORIGINAL stale task has to be embedded directly in this text.
function buildStalenessEvidenceText(candidate, now = Date.now()) {
  const { task, reasons, lastActivityTs: lastTs } = candidate;
  const ageDays = lastTs != null ? formatAgeDays(now - lastTs) : null;
  const rawText = (task.promptContext && task.promptContext.rawText) || task.title || '(no title/rawText recorded)';
  // Absolute dates alongside the relative day-count (2026-08-22, Grimmethy: "I don't have
  // information in the task page about when it was actually set up" -- caught live, the
  // dashboard task detail page only ever showed the STALENESS-AUDIT task's own short
  // history, never the ORIGINAL flagged task's real creation/last-activity dates) --
  // "5 days old" stops being self-explanatory the moment someone reads this later than
  // the moment it was generated; an absolute date never does.
  const createdAtIso = task.createdAt || null;
  const lastActivityIso = lastTs != null ? new Date(lastTs).toISOString() : null;
  const lines = [
    `Original task ID: ${task.id}`,
    `Original title: ${task.title || '(none)'}`,
    `Original source: ${task.source || 'unknown'}`,
    `Original task created: ${createdAtIso || 'unknown (no createdAt recorded)'}`,
    lastActivityIso
      ? `Last forward progress: ${lastActivityIso} (${ageDays} day(s) ago)`
      : 'Last forward progress: unknown (no usable timestamp)',
    `Flagged because: ${reasons.join(', ')}`,
    `localRejectCount: ${task.localRejectCount != null ? task.localRejectCount : 0}`,
    '',
    'Original task text/request:',
    rawText,
    '',
    `Most recent blockedReason: ${task.blockedReason || '(none recorded)'}`,
  ];
  if (task.priorRejectionFeedback) {
    const feedback = Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [task.priorRejectionFeedback];
    lines.push('', 'Prior rejection feedback:', ...feedback.map((f, i) => `${i + 1}. ${f}`));
  }
  // 2026-08-23, Grimmethy: "What really makes a task stale is if it's already been
  // completed or redundant in some way. How do we check for that?" -- surfaced directly
  // here (not left for the premise-recheck to rediscover on its own) so the model's own
  // grep queries start from a concrete lead instead of guessing which files to check.
  if (candidate.touchedFiles && candidate.touchedFiles.length > 0) {
    lines.push('', `Real commits landed AFTER this task was created, touching file(s) it names: ${candidate.touchedFiles.join(', ')} -- strong evidence something already addressed this, though NOT a confirmed verdict on its own; verify against the real current content of these files.`);
  }
  return lines.join('\n');
}

// Gate: a staleness-audit task is only meaningful when the original title
// names a concrete file:line so the audit can target real code.
function titleHasFileLineRef(title) {
  if (!title) return false;
  // Requires a real file extension (letter-led, e.g. .js:12) before the line number,
  // so version-like text such as 'v1.2:3' does not count as a file:line reference.
  return /\.[A-Za-z]\w{0,9}:\d+/.test(title);
}

// domain must be the consumer's real defaultDomain (task-sources.js's getConfig() value),
// passed in rather than hardcoded here -- same convention buildAuditTask (pipeline-self-
// audit.js) already follows.
function buildStalenessAuditTask(candidate, domain) {
  const { task, reasons, lastActivityTs: lastTs } = candidate;
  if (!titleHasFileLineRef(task.title)) return null;
  const id = `staleness-audit-${task.id}-${Date.now()}`;
  return {
    id,
    domain,
    source: 'staleness_audit',
    title: `Staleness audit: "${task.title || task.id}" (${reasons.join(', ')})`,
    promptContext: {
      originalTaskId: task.id,
      // Which QUEUE domain the flagged task itself belongs to (adhoc, project_search,
      // default, ...) -- NOT this staleness-audit task's own `domain` above (always
      // defaultDomain). Threaded through to markStalenessAuditReported() so coverage can
      // track per-domain throughput -- see pickFairCandidate()'s own header for why.
      originalDomain: task.domain || null,
      // Structured, dashboard-renderable fields (2026-08-22, Grimmethy: "I don't have
      // information in the task page about when it was actually set up") -- alongside
      // evidenceText's prose version below (what the MODEL reads), so the dashboard can
      // show the original task's real dates directly without parsing prose.
      originalTitle: task.title || null,
      originalCreatedAt: task.createdAt || null,
      originalLastActivityAt: lastTs != null ? new Date(lastTs).toISOString() : null,
      // Stamped so local-draft.js's deterministic-recheck short-circuit (see
      // staleness-fastpath.js's own header) can re-run the ORIGINAL scanner rule against
      // current file content without a second queue read -- every task JSON this package
      // writes is meant to be self-contained (see task-sources.js's own header), and this
      // is exactly the same "embed what a later step needs, don't make it re-fetch"
      // principle every other promptContext field here already follows.
      originalSource: task.source || null,
      originalRule: (task.promptContext && task.promptContext.rule) || null,
      originalFile: (task.promptContext && task.promptContext.file) || null,
      reasons,
      evidenceText: buildStalenessEvidenceText(candidate),
    },
  };
}

// Picks which candidate to file a report for next -- 2026-08-23, Grimmethy: "So why then
// does adhoc tasks still show 35 blocked? It hasn't gone down." Found live: plain
// oldest-first (candidates[0] after findStalenessCandidates' own age-sort) meant whichever
// domain happened to contain the globally-oldest neglected task kept winning every single
// tick -- coverage showed 8 straight project_search picks in a row while 28 real, evidenced
// adhoc candidates (16 with concrete git-log proof) sat untouched simply because they
// weren't quite as old. Age alone isn't fair across domains with very different task
// volumes/lifecycles.
//
// Fix: group by task.domain, rank domains by how long it's been since THAT domain last
// had a report filed (never-reported domains first, ties by real age) using coverage's own
// `domain`+`reportedAt` fields (see markStalenessAuditReported, task-sources.js), then pick
// the oldest candidate within the most-overdue domain. A domain with a huge, ancient
// backlog no longer permanently starves every other domain's real candidates.
function pickFairCandidate(candidates, coverage = {}) {
  if (!candidates || candidates.length === 0) return null;

  const domainLastReportedMs = {};
  for (const entry of Object.values(coverage)) {
    if (!entry || !entry.domain || !entry.reportedAt) continue;
    const ts = Date.parse(entry.reportedAt);
    if (!Number.isFinite(ts)) continue;
    if (!(entry.domain in domainLastReportedMs) || ts > domainLastReportedMs[entry.domain]) {
      domainLastReportedMs[entry.domain] = ts;
    }
  }

  const ranked = candidates.slice().sort((a, b) => {
    const domainA = a.task.domain || '(none)';
    const domainB = b.task.domain || '(none)';
    // A domain with no prior report at all is maximally overdue -- sorts before any
    // domain with a real reportedAt, however old.
    const lastA = domainA in domainLastReportedMs ? domainLastReportedMs[domainA] : -Infinity;
    const lastB = domainB in domainLastReportedMs ? domainLastReportedMs[domainB] : -Infinity;
    if (lastA !== lastB) return lastA - lastB;
    return (a.lastActivityTs || 0) - (b.lastActivityTs || 0);
  });
  return ranked[0];
}

module.exports = {
  DEFAULT_STALENESS_THRESHOLD_DAYS,
  DEFAULT_COOLDOWN_DAYS,
  stalenessThresholdMs,
  cooldownMs,
  lastActivityTs,
  isStaleByAge,
  isFabricationRepeat,
  hasExhaustedRetries,
  candidateFilePaths,
  findFilesTouchedSince,
  extractCreatedSymbols,
  symbolDefinedInRepo,
  alreadyImplementedSignal,
  invalidPremiseSignal,
  normalizeTaskTokens,
  findDuplicateTask,
  isDecomposeLoop,
  findStalenessCandidates,
  SELF_AUDIT_SOURCES,
  buildStalenessEvidenceText,
  buildStalenessAuditTask,
  titleHasFileLineRef,
  pickFairCandidate,
  auditEmitter,
  wireStalenessFlagAction,
  emitAlreadyImplemented,
};
