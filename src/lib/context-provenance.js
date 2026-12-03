'use strict';

// Context provenance stamp (v2, 2026-11-03). Pure module: given the grounding result, the
// orient result, and the task itself, returns a small JSON-serializable object describing
// which grounding sources fed this draft. No file I/O, no LLM, no GPU. Used by the adhoc
// plan pass to attach `task.contextProvenance` so downstream consumers (queue/done records,
// review prompts, the ops-index) can answer "what context did task X get, and did it help?"
//
// `grounding` MUST be the object buildPlanGrounding returns ({ text, anchorPaths, grepHits, mapPaths, mapStats }), never task._planGrounding: that field is only the grounding
// TEXT (a string), and a string reads as 'no grounding' (all zeros, planWasGrounded false) even when the plan was grounded.
//
// v2 adds `applicable` (grounding present, or substanceGated) and, when applicable, the
// codebase-map fields mapFileCount / mapPaths / mapStats. v1 keys are unchanged.
//
// Contract: deterministic first, no model call; serialized size under 2048 bytes measured in
// Buffer.byteLength (trim mapPaths first, then anchorPaths and grepHitFiles); kill switch
// AGENT_MANAGER_CONTEXT_PROVENANCE=false (default on, checked by the caller in local-draft.js);
// failure is swallowed with console.warn and never fails a draft.

const MAX_ANCHOR_PATHS = 12;
const MAX_GREP_HIT_FILES = 12;
const MAX_MAP_PATHS = 12;
const SERIALIZED_SIZE_LIMIT = 2048;
const TRIM_LIST_LIMIT = 6;

const MAP_STAT_KEYS = [
  'enabled',
  'matched',
  'included',
  'skippedDuplicate',
  'skippedUnreadable',
  'error',
  'truncated',
  'droppedByBudget',
];

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function buildContextProvenance({ grounding, orient, task, substanceGated = false }) {
  const anchorPaths = (grounding && Array.isArray(grounding.anchorPaths))
    ? grounding.anchorPaths.slice(0, MAX_ANCHOR_PATHS)
    : [];

  const grepHitFilesSet = new Set();
  if (grounding && Array.isArray(grounding.grepHits)) {
    for (const h of grounding.grepHits) {
      if (h && h.file) grepHitFilesSet.add(h.file);
    }
  }
  const grepHitFiles = [...grepHitFilesSet].slice(0, MAX_GREP_HIT_FILES);

  const groundingChars = (grounding && typeof grounding.text === 'string')
    ? grounding.text.length
    : 0;

  const priorRejectionCount = Array.isArray(task && task.priorRejectionFeedback)
    ? task.priorRejectionFeedback.length
    : 0;

  const priorVerdictCount = (task && task.promptContext && task.promptContext.priorVerdict
    && task.promptContext.priorVerdict.verdict === 'needs-work')
    ? 1
    : 0;

  const applicable = Boolean(grounding) || Boolean(substanceGated);

  let stamp = {
    v: 2,
    anchorFileCount: (grounding && Array.isArray(grounding.anchorPaths)) ? grounding.anchorPaths.length : 0,
    anchorPaths,
    grepQueryCount: (grounding && Array.isArray(grounding.grepHits))
      ? new Set(grounding.grepHits.map((h) => h && h.query)).size
      : 0,
    grepHitFileCount: grepHitFiles.length,
    grepHitFiles,
    groundingChars,
    planWasGrounded: !!(grounding && grounding.text),
    orientRan: !!orient,
    orientTurns: orient && typeof orient.turnsUsed === 'number' ? orient.turnsUsed : null,
    priorRejectionCount,
    priorVerdictCount,
    applicable,
  };

  if (applicable) {
    const rawMapPaths = (grounding && Array.isArray(grounding.mapPaths)) ? grounding.mapPaths : [];
    const ms = (grounding && grounding.mapStats) ? grounding.mapStats : null;
    const mapStats = {};
    for (const key of MAP_STAT_KEYS) {
      mapStats[key] = (grounding && ms && ms[key] !== undefined) ? ms[key] : null;
    }
    stamp = {
      ...stamp,
      mapFileCount: rawMapPaths.length,
      mapPaths: rawMapPaths.slice(0, MAX_MAP_PATHS),
      mapStats,
    };
  }

  // Bounded trim loop. Each pass either empties mapPaths, cuts the two lists to
  // TRIM_LIST_LIMIT, or drops one entry, so the loop always terminates.
  let trimmedToLimit = false;
  while (byteSize(stamp) >= SERIALIZED_SIZE_LIMIT) {
    if (stamp.mapPaths && stamp.mapPaths.length > 0) {
      stamp = { ...stamp, mapPaths: [] };
      continue;
    }
    if (stamp.anchorPaths.length > TRIM_LIST_LIMIT || stamp.grepHitFiles.length > TRIM_LIST_LIMIT) {
      stamp = {
        ...stamp,
        anchorPaths: stamp.anchorPaths.slice(0, TRIM_LIST_LIMIT),
        grepHitFiles: stamp.grepHitFiles.slice(0, TRIM_LIST_LIMIT),
      };
      continue;
    }
    if (stamp.anchorPaths.length > 0 || stamp.grepHitFiles.length > 0) {
      stamp = {
        ...stamp,
        anchorPaths: stamp.anchorPaths.slice(0, Math.max(0, stamp.anchorPaths.length - 1)),
        grepHitFiles: stamp.grepHitFiles.slice(0, Math.max(0, stamp.grepHitFiles.length - 1)),
      };
      continue;
    }
    break;
  }
  trimmedToLimit = byteSize(stamp) < SERIALIZED_SIZE_LIMIT;
  if (!trimmedToLimit) {
    console.warn('context-provenance: stamp still over size limit after trimming');
  }

  return stamp;
}

module.exports = { buildContextProvenance };
