'use strict';

const { checkDraftGrounding } = require('./file-path-grounding.js');

// Unified fault-side classifier registry (2026-09-06, Blocked-task root-cause
// classification concept, Design option A -- Grimmethy: "we have a lot of repeat
// offenders that keep ending up in blocked... if we get this working we can stop
// focusing entirely on agent-manager and start building up plugins").
//
// Before this file, exactly two mechanisms independently classified a blocked task,
// with no shared vocabulary: reject-retry-check.js's two bespoke structural gates
// (hasUnreliableGrounding, the external-dependency skip -- both inspect real
// structured task fields, added the same day this file was) and
// pipeline-self-audit.js's categorizeBlockedReason/REASON_CATEGORIES (a flat
// keyword-substring list against blockedReason TEXT only, feeding findAuditClusters'
// cluster-reporting). A category discovered in one never benefited the other.
//
// The organizing question every classifier answers, per the "Model or Harness"
// fault-localization research (arXiv 2607.28802): which side of the model/harness/
// environment boundary actually failed, and does that mean retrying could ever help?
// A harness bug (a fetch/anchor-matching/tool defect) or an environment gap (a missing
// external resource) will reproduce identically no matter how many times the SAME
// model is asked to redraft against the SAME broken input -- only a genuine model-side
// misstep (a hallucination, an incomplete edit, an empty response) is worth a blind
// retry at all. This is a GENERAL question askable about a failure shape not yet
// discovered, unlike a keyword list that only recognizes patterns someone already
// wrote a keyword for.
//
// Ordered, first-match-wins (same convention REASON_CATEGORIES already used) -- a
// fabricated claim is more actionable to report/escalate on its own than a generic
// refusal, so more specific/structural classifiers are checked first.

// Checked first, from task.history rather than free-text blockedReason -- a precise,
// mechanical signal (the one that found the real grep-codebase-tool.js bug, 2026-08-19)
// rather than a keyword guess. Kept RETRYABLE, deliberately: unlike an anchor-matcher
// running against unchanged file content, the PLAN pass proposes different search terms
// on each attempt, so a retry can genuinely surface different real results next time --
// same visible harness-side symptom, different retry-worthiness, exactly the
// distinction the Model-or-Harness research names.
function hasZeroHitHarnessSearch(task) {
  const hist = Array.isArray(task.history) ? task.history : [];
  return hist.some((h) => h.stage === 'harness-search' && /\b0\s+(hit|result)\(s\)/.test(h.detail || ''));
}

// 2026-09-06: root-caused live via pipeline-forensics-fix-ac-8 -- a candidate-fulfillment
// task whose cited code couldn't be anchor-matched in its target file at all
// (windowFetchedFileContent, src/sdk/candidate-fulfillment.js, falls back to
// confidence:'none': an unstructured blind slice of the file, explicitly prefixed
// "[LOW-CONFIDENCE GROUNDING: no reliable anchor found... may not contain the real
// target]"). The model correctly refused rather than fabricate an edit against
// admittedly-unreliable grounding -- but refreshCandidateFetchedFiles() re-derives the
// SAME deterministic anchor search from the SAME unchanged file on every retry, so a
// blind requeue can only ever reproduce identical grounding and fail identically.
// Structurally futile, not stochastically unlucky -- HARNESS-side, not retryable.
function hasUnreliableGrounding(task) {
  const fetchedFiles = task.promptContext && task.promptContext.fetchedFiles;
  // A file fetched only as CONTEXT (referenced in prose, not a declared edit target: entry.context === true) never needs an anchor -- it must not park a task whose real
  // target anchored fine (function-length-fix-ac-24: its second file was context-only).
  return Array.isArray(fetchedFiles) && fetchedFiles.some((f) => f && !f.context && f.anchorConfidence === 'none');
}

function buildUnreliableGroundingQuestion(task) {
  const fetchedFiles = (task.promptContext && task.promptContext.fetchedFiles) || [];
  const badFiles = fetchedFiles.filter((f) => f && !f.context && f.anchorConfidence === 'none').map((f) => f.path).filter(Boolean);
  return [
    `The grounding-fetch could not find a reliable anchor for this candidate's cited code in `
      + `${badFiles.join(', ') || 'its target file'} -- every draft attempt sees the same `
      + 'unstructured, low-confidence file slice (a blind requeue cannot fix this; the anchor '
      + 'search is deterministic against unchanged file content), so this was escalated after '
      + 'ONE rejection instead of burning further identical retries.',
    '',
    'Likely causes: the candidate\'s own citation of the target code is stale or wrong (check '
      + 'whether the described code still exists, possibly already fixed by a sibling task), '
      + 'or the anchor-matching heuristic missed a real match that does exist. If the '
      + 'underlying issue is already resolved, Archive this task. If the citation is wrong but '
      + 'the issue is real, re-file the candidate with an accurate code citation.',
  ].join('\n');
}

// 2026-09-06: root-caused live via AC-16/AC-18 (real, duplicate pipeline_forensics_fix
// candidates) -- both assumed a prerequisite feature already existed in the codebase
// when it never did. src/candidate-premise-check.js's postImplementCheck wiring
// produces this exact "Invalid premise: " prefix (matching the wording
// finalizeCandidateFulfillment's own split-gated premiseCheck hook already uses) when a
// candidate's own stated claim about the current code doesn't hold up. ENVIRONMENT-side,
// not retryable: the false premise lives in the CANDIDATE itself (an earlier
// generation/forensics stage), not in this draft -- redrafting the same candidate
// against the same false premise reproduces the identical block every time.
function hasInvalidPremise(task) {
  return /^invalid premise:/i.test(String(task.blockedReason || '').trim());
}

function buildInvalidPremiseQuestion(task) {
  return [
    `This candidate's own Problem statement makes a claim about agent-manager's current `
      + `code that a deterministic/model check found does not hold up: `
      + `"${String(task.blockedReason || '').replace(/^invalid premise:\s*/i, '')}".`,
    '',
    'A blind redraft cannot fix this -- the false premise is in the candidate itself, not '
      + 'in how it was implemented. Check whether the premise was ever true (a prerequisite '
      + 'that was simply never built, or already superseded by a sibling task) and either '
      + 'Archive this candidate or re-file it with an accurate premise.',
  ].join('\n');
}

// Policy-change escalation (brain dump "Pipeline yellow hardening 5/8, revised"): review-task.js blocks with "Policy change: ..." when a draft changes how the pipeline itself
// behaves (src/policy-change.js) and no replay over finished work can settle it. DESIGN-side, not retryable: a redraft cannot decide whether the behaviour should ship.
function hasPolicyChangeEscalation(task) {
  return /^policy change:/i.test(String(task.blockedReason || '').trim());
}

function buildPolicyChangeQuestion(task) {
  const brief = task.policyChange && typeof task.policyChange.brief === 'string' ? task.policyChange.brief : '';
  return brief || `${String(task.blockedReason || '').replace(/^policy change:\s*/i, '')}\n\nThis draft changes how the pipeline itself behaves and no replay can settle it: ship it as drafted, ship it with constraints (say which), or Archive the task.`;
}

// concept-candidate-grounding-gate-3e9bec: the candidate-generator grounding checks
// (arch_import / arch_discovery / deep_dive) emit this exact "fabricated file path(s)"
// prefix via the shared deterministic Check 0 (candidate-path-grounding.js) when the
// write-up's `Files:` line names a path that resolves NOWHERE in the target repo -- not
// even by basename walk. MODEL-side, but NOT retryable: the plan pass proposes fresh
// search terms each attempt yet the model keeps fabricating the Files: line, so every
// blind redraft reproduces the identical block until the retry budget burns out (measured
// live: 3 qwen passes all re-inventing `src/agent-manager/task-queue.js`). Escalate after
// ONE rejection instead. blockedReason shape: "Ungrounded draft: fabricated file path(s): ...".
function hasFabricatedFilePath(task) {
  const draft = task.draft || '';
  const searchResults = (task.promptContext && task.promptContext.searchResults) || [];
  const unfoundPaths = checkDraftGrounding(draft, searchResults);
  return unfoundPaths.length > 0;
}

function buildFabricatedFilePathQuestion(task) {
  const detail = String(task.blockedReason || '').replace(/^ungrounded draft:\s*/i, '').trim();
  return [
    `This candidate's implement pass cited destination file path(s) that do not exist in the `
      + `target repo: ${detail}`,
    '',
    'A blind redraft cannot fix this -- the plan proposes different search terms each attempt '
      + 'but the model keeps inventing the Files: line. Either the underlying finding maps to a '
      + 'real file the search simply missed (re-file the candidate with the accurate path), or '
      + 'there is genuinely no applicable site in the target repo (Archive this task).',
  ].join('\n');
}

// candidate-path-grounding.js's checkCitedSymbols -- the same deterministic-fabrication
// reasoning as hasFabricatedFilePath above, one level down: the Files: line resolved to a
// real file, but the write-up's prose cites a specific symbol that grep confirms is not
// textually present in it. blockedReason shape: "Ungrounded draft: fabricated symbol
// citation(s): ...".
function hasFabricatedSymbolCitation(task) {
  return /^ungrounded draft:\s*fabricated symbol citation/i.test(String(task.blockedReason || '').trim());
}

// 2026-09-19: review-task.js's 'block-no-context' gate (empty-approval-decision.js): a
// candidate-doc source (arch_discovery) was given ZERO source files, so any draft is ungrounded.
// HARNESS-side (the context assembly, not the model) and NOT retryable: a requeue keeps the same
// stored promptContext.files, so every redraft sees the same empty context and re-blocks.
function hasNoContextFiles(task) {
  return /^deterministic gate: \S+ was given no source files/i.test(String(task.blockedReason || '').trim());
}

function buildNoContextFilesQuestion(task) {
  return [
    `This task was drafted with no source files in its context: ${String(task.blockedReason || '').replace(/^deterministic gate:\s*/i, '')}`,
    '',
    'A blind requeue cannot fix this -- it re-sends the same stored (empty) context. Check whether the '
      + 'graph/community names files that no longer exist or cannot be read (rebuild the graph), or '
      + 'regenerate the task so its context is rebuilt from the current generator, then requeue.',
  ].join('\n');
}

function buildFabricatedSymbolCitationQuestion(task) {
  const detail = String(task.blockedReason || '').replace(/^ungrounded draft:\s*/i, '').trim();
  return [
    `This candidate's implement pass cited a symbol name that does not appear anywhere in `
      + `the file(s) it named: ${detail}`,
    '',
    'A blind redraft cannot fix this -- the cited file is unchanged each attempt, so the '
      + 'model keeps re-citing the same non-existent name. Either the finding is about a '
      + 'differently-named real symbol (re-file the candidate with the accurate citation), or '
      + 'there is genuinely no applicable site (Archive this task).',
  ].join('\n');
}

// Infrastructure-attribution predicate (HUB0195 · 1/4) -- the shared answer to
// "did the model ever actually see this work?" for a blocked task. It keys ONLY on
// signals already stamped elsewhere (no new classification approach, deliberately not
// an entry in REASON_CATEGORIES/CLASSIFIERS -- those are keyword/structural
// fault-side categories, and there is no 'infra-error' category to hang this on):
//   task.infraErrorBefore === true -- the sticky flag agentic-draft-common.js's
//     BLOCKER-TYPE: infra-error branch stamps (src/agentic-draft-common.js,
//     "Agentic implement pass tagged BLOCKER-TYPE: infra-error -- ..."), retained
//     across requeue so the attempt that first hit the outage stays attributable;
//   task.infraErrorNote -- the same branch's per-attempt summary (deleted on
//     requeue by reject-retry-check.js, so a non-empty string means the CURRENT
//     attempt itself was infra-attributed);
//   task.blockedReason containing 'apparent infra outage' -- scripts/local-worker.sh's
//     draft-failure infra-outage wording ("draft call failed ... on an apparent
//     infra outage ..."), the local-worker path that never goes through
//     agentic-draft-common.js.
// HUB0196 · 1/3 additions -- explicit infra-attribution signals on the task itself:
//   task.category === 'infra-error' -- the 'infra-error' category the shared
//     sort-budget contract stamps on infra-skip/infra-cap-hit events;
//   task.blockedReason naming the infra layer by name: a Node errno
//     (ECONNRESET/ECONNREFUSED/ETIMEDOUT/EAI_AGAIN/ENOTFOUND/EPIPE), an HTTP 5xx
//     status, or pool exhaustion.
// Pure predicate, no side effects: consumers (reject-retry-check.js's
// stampBrainDumpSortExhausted gate, apply-group-a-brain-dump.js's
// recoverableSortSkip gate) use it to decide whether a draft failure consumed any of
// the task's sort-attempt budget at all.
// Infra-layer failure wordings recognized in a blockedReason (HUB0196 · 1/3).
// Deliberately does NOT match a bare 'timeout' word: the HUB0195 tests pin a
// timeout-worded blockedReason WITHOUT stamped infra signals as NOT infra-attributed
// (only the exact local-worker "apparent infra outage" wording counts there), so this
// list stays to wordings that name the infra layer itself.
const INFRA_BLOCKED_REASON_PATTERNS = [
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE/,
  // HTTP-context 5xx: requires HTTP/status framing so a bare number like
  // "src/foo.js:512" or "520 lines" never reads as infra (HUB0195 fix).
  /(?:HTTP\/[\d.]+\s+|HTTP\s+|status\s+(?:code\s+)?|status\s*:\s*)\d{3}|Service\s+Unavailable|Bad\s+Gateway|Gateway\s+Timeout/i,
  /pool[ -_]?exhaust/i,
];

function isInfraError(task) {
  if (!task || typeof task !== 'object') return false;
  if (task.category === 'infra-error') return true;
  if (task.infraErrorBefore === true) return true;
  if (typeof task.infraErrorNote === 'string' && task.infraErrorNote.length > 0) return true;
  if (typeof task.blockedReason === 'string') {
    if (task.blockedReason.includes('apparent infra outage')) return true;
    if (INFRA_BLOCKED_REASON_PATTERNS.some((re) => re.test(task.blockedReason))) return true;
  }
  return false;
}

// Keyword categories over blockedReason text, same ones used by hand triaging this
// session's blocked queue, same priority order. faultSide:'model' -- a keyword match on
// the draft's own text/behavior -- and retryable:true for all six: no real evidence yet
// that any of them are mis-classified, so this pass makes their fault-side visible
// without changing any existing retry decision (see this file's own header for why that
// caution matters -- Design option B was explicitly deferred for the same reason).
//
// json-parse-failure (2026-09-09, closing the deferred Design option B gap this file's
// header named): the AC-45/AC-59-shaped block "Invalid JSON in Group B implementResponse:
// <parse message>" (src/apply-group-b.js, stamped by recordApplyOutcome in
// src/apply-task.js) and "false positive"-worded blocks contained none of the five
// substrings above and fell through categorizeBlockedReason's null into classifyBlockedTask's
// uncategorized bucket. Deliberately SCOPED, per the gap's own warning: each keyword is a
// specific multi-word phrase a human would actually write in a blockedReason -- no bare
// single tokens -- and nothing here is a generic word that could itself be mis-read as
// evidence of a JSON failure (the failure the gap warned about re-introducing).
const REASON_CATEGORIES = [
  { key: 'fabricated-ungrounded-claim', keywords: ['fabricat', 'hallucinat', 'unverified claim', 'ungrounded'] },
  { key: 'refusal-no-changes-needed', keywords: ['no-changes-needed', 'refus'] },
  { key: 'empty-degenerate-draft', keywords: ['empty', 'degenerate', 'no actual implementation', 'no implementation', 'no code'] },
  { key: 'truncated-draft', keywords: ['truncat'] },
  { key: 'inconclusive-review', keywords: ['inconclusive'] },
  { key: 'json-parse-failure', keywords: ['invalid json', 'unexpected end of json', 'unexpected token', 'false positive'] },
];

function categorizeBlockedReason(reason) {
  const lower = (reason || '').toLowerCase();
  for (const { key, keywords } of REASON_CATEGORIES) {
    if (keywords.some((kw) => lower.includes(kw))) return key;
  }
  return null;
}

// The full ordered classifier list. Each entry's `classify(task)` returns
// `{ category, faultSide, retryable }` or null (does not apply); `buildQuestion(task)`
// is only present on non-retryable entries that need to STAMP a fresh
// needsClarification themselves (a task already carrying one from an earlier gate --
// e.g. external-dependency, stamped at draft time -- never reaches buildQuestion; see
// classifyBlockedTask's own header).
const CLASSIFIERS = [
  {
    // Checked FIRST, before every other structural classifier and the REASON_CATEGORIES
    // keyword spread: a task carrying the structured reviewInconclusive flag (stamped
    // upstream by the gate in local-draft.js) is, by definition, an inconclusive-review
    // block -- no free-text keyword match is needed or wanted. This makes the reliable
    // structured flag take precedence over the fragile 'inconclusive' substring match on
    // blockedReason, which is kept below as a fallback for legacy tasks that predate the
    // flag. faultSide/retryable mirror the keyword entry's values exactly (model-side,
    // still worth a blind redraft: an inconclusive review is a stochastic coin-flip, not
    // a deterministic harness/environment fault).
    name: 'inconclusive-review-flag',
    classify(task) {
      if (task && task.reviewInconclusive === true) {
        return { category: 'inconclusive-review', faultSide: 'model', retryable: true };
      }
      return null;
    },
  },
  {
    name: 'external-dependency',
    // Stamped at DRAFT time by local-agentic-write-draft.js's detectExternalDependency
    // (AC-13a) -- this classifier only RECOGNIZES it, never builds a fresh question;
    // the one already on the task (crafted with the specific external resource named)
    // must never be overwritten.
    classify(task) {
      if (task.needsClarification && task.needsClarification.reason === 'external-dependency') {
        return { category: 'external-dependency', faultSide: 'environment', retryable: false };
      }
      return null;
    },
  },
  {
    // Ordered first among the escalations: the reason text can mention gates and thresholds that the keyword classifiers below would otherwise claim.
    name: 'policy-change',
    classify(task) {
      if (hasPolicyChangeEscalation(task)) return { category: 'policy-change', faultSide: 'design', retryable: false };
      return null;
    },
    buildQuestion: buildPolicyChangeQuestion,
  },
  {
    name: 'unreliable-grounding',
    classify(task) {
      if (hasUnreliableGrounding(task)) {
        return { category: 'unreliable-grounding', faultSide: 'harness', retryable: false };
      }
      return null;
    },
    buildQuestion: buildUnreliableGroundingQuestion,
  },
  {
    name: 'invalid-premise',
    classify(task) {
      if (hasInvalidPremise(task)) {
        return { category: 'invalid-premise', faultSide: 'environment', retryable: false };
      }
      return null;
    },
    buildQuestion: buildInvalidPremiseQuestion,
  },
  {
    // Ordered BEFORE harness-search-zero-results and the REASON_CATEGORIES keyword spread:
    // the "fabricated file path" reason also contains "ungrounded"/"fabricat", which the
    // retryable `fabricated-ungrounded-claim` keyword classifier would otherwise shadow it
    // with. See hasFabricatedFilePath's comment.
    name: 'fabricated-file-path',
    classify(task) {
      if (hasFabricatedFilePath(task)) {
        return { category: 'fabricated-file-path', faultSide: 'model', retryable: false };
      }
      return null;
    },
    buildQuestion: buildFabricatedFilePathQuestion,
  },
  {
    // Ordered BEFORE harness-search-zero-results and the REASON_CATEGORIES keyword spread
    // for the same reason as fabricated-file-path just above: "fabricated symbol
    // citation" also contains "ungrounded"/"fabricat".
    name: 'fabricated-symbol-citation',
    classify(task) {
      if (hasFabricatedSymbolCitation(task)) {
        return { category: 'fabricated-symbol-citation', faultSide: 'model', retryable: false };
      }
      return null;
    },
    buildQuestion: buildFabricatedSymbolCitationQuestion,
  },
  {
    name: 'no-context-files',
    classify(task) {
      if (hasNoContextFiles(task)) {
        return { category: 'no-context-files', faultSide: 'harness', retryable: false };
      }
      return null;
    },
    buildQuestion: buildNoContextFilesQuestion,
  },
  {
    name: 'harness-search-zero-results',
    classify(task) {
      if (hasZeroHitHarnessSearch(task)) {
        return { category: 'harness-search-zero-results', faultSide: 'harness', retryable: true };
      }
      return null;
    },
  },
  {
    // 2026-12-09 (this task): the plan pass output was truncated by the model's context
    // ceiling (doneReason 'length') before completing. This is a recoverable failure --
    // a blind retry may succeed because the model's next roll can allocate context
    // differently, or the task can be re-queued with a reduced evidence bundle. Distinct
    // from plan-quality (a complete but inadequate plan) which genuinely cannot be fixed
    // by retry. Classified as faultSide:'model', retryable:true: a retry is the right
    // recovery, not a human decision.
    name: 'plan-truncated',
    classify(task) {
      if (/plan pass degenerate: truncated/i.test(String(task.blockedReason || ''))) {
        return { category: 'plan-truncated', faultSide: 'model', retryable: true };
      }
      return null;
    },
  },
  {
    // 2026-11-22 (HUB0822 · 2/3): the plan pass produced a degenerate/empty/non-actionable
    // output (no actionable steps, empty plan, etc.). This is a plan-quality issue, not an
    // infra-error -- the model failed to produce a useful plan, not a harness/environment
    // failure. Classified as faultSide:'model', retryable:false: a blind retry cannot fix a
    // degenerate plan (the same model will produce the same degenerate output).
    name: 'plan-pass-degenerate',
    classify(task) {
      const reason = String(task.blockedReason || '');
      if (/truncated/i.test(reason)) return null;
      if (/plan pass degenerate/i.test(reason)) {
        return { category: 'plan-quality', faultSide: 'model', retryable: false };
      }
      return null;
    },
  },
  ...REASON_CATEGORIES.map(({ key, keywords }) => ({
    name: key,
    classify(task) {
      const lower = (task.blockedReason || '').toLowerCase();
      if (keywords.some((kw) => lower.includes(kw))) {
        return { category: key, faultSide: 'model', retryable: true };
      }
      return null;
    },
  })),
];

// The single entry point every consumer (reject-retry-check.js's retry-safety decision,
// pipeline-self-audit.js's cluster-reporting) should call instead of maintaining its
// own classification logic. Falls back to {category:'uncategorized', faultSide:'model',
// retryable:true} for anything not explicitly classified -- preserves the CURRENT
// blind-retry behavior for the unclassified majority, so adding this registry is
// additive, never a behavior change for a task no classifier recognizes.
function classifyBlockedTask(task) {
  for (const classifier of CLASSIFIERS) {
    const result = classifier.classify(task);
    if (result) return { ...result, classifierName: classifier.name };
  }
  return { category: 'uncategorized', faultSide: 'model', retryable: true, classifierName: null };
}

// signature format unchanged from pipeline-self-audit.js's own prior implementation
// (`${source}::${category}`) -- findAuditClusters/coverage/buildAuditTask all key off
// this exact shape, so this stays a pure delegation with zero behavior change there.
// One signature per task -- null means "not confidently categorizable, skip it." A
// genuinely unique/ambiguous blocked task is exactly the kind of thing that needs a
// human's own judgment, not a pattern report.
function signatureForTask(task) {
  const { category, classifierName } = classifyBlockedTask(task);
  if (!classifierName || category === 'uncategorized') return null;
  return `${task.source || 'unknown'}::${category}`;
}

// A classifier entry with a buildQuestion -- used by reject-retry-check.js to stamp a
// fresh needsClarification for a non-retryable classification that doesn't already
// carry one (unlike external-dependency, which is always pre-stamped at draft time).
function findClassifier(name) {
  return CLASSIFIERS.find((c) => c.name === name) || null;
}

// 2026-11-22 (HUB0822 · 2/3): exported for direct use by plan-pass routing logic
// (HUB0822 · 1/3) and tests (HUB0822 · 3/3). Detects 'Plan pass degenerate' in
// blockedReason -- a plan-quality issue, not an infra-error.
function isDegeneratePlanPass(task) {
  const reason = String(task.blockedReason || '');
  return /plan pass degenerate/i.test(reason) && !/truncated/i.test(reason);
}

// HUB0957 · 2/2: the exact wording an ungrounded-path report must keep. `<path>` is the
// placeholder for one cited path that the harness search did not find. Kept as one constant
// so every report uses identical wording.
const UNGROUNDED_PATH_TEMPLATE = 'Ungrounded draft: the draft cites `<path>` as a real file, but that path is not among the files the harness search actually found';

// Fills the template for one unfound path. Uses split/join rather than a regex replace so
// `$` characters in a path are taken literally. Throws TypeError for a non-string path.
function formatUngroundedPathMessage(path) {
  if (typeof path !== 'string') throw new TypeError('formatUngroundedPathMessage: path must be a string');
  return UNGROUNDED_PATH_TEMPLATE.split('<path>').join(path);
}

module.exports = {
  UNGROUNDED_PATH_TEMPLATE,
  formatUngroundedPathMessage,
  CLASSIFIERS,
  REASON_CATEGORIES,
  classifyBlockedTask,
  categorizeBlockedReason,
  hasZeroHitHarnessSearch,
  hasUnreliableGrounding,
  hasInvalidPremise,
  hasPolicyChangeEscalation,
  hasFabricatedFilePath,
  hasFabricatedSymbolCitation,
  hasNoContextFiles,
  isInfraError,
  isDegeneratePlanPass,
  signatureForTask,
  findClassifier,
};
