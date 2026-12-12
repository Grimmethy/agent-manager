'use strict';

// Missing-file repair decision module (2026-12-09, stalled-task bucket fix).
//
// Pure, model-call-free gate that runs AFTER an agentic implement pass completes and
// BEFORE review. It answers one question: does the pass's own tool-call log reference a
// repo file that does not actually exist? If so, the agent gets one more chance to
// verify or create it; if not, the task advances to review.
//
// Design contract:
//   - NO model calls, no network, no subprocesses. Every read is fs.existsSync on the
//     repo root. This makes it safe to run inline in the implementation loop and
//     trivially unit-testable.
//   - Deterministic: the regex extracts file paths from the agent's own tool-call log
//     (the same shape the fact-checker uses), and fs.existsSync is the only check.
//   - Bounded: LIMIT=2 is the maximum number of repair attempts before blocking. The
//     stalled-task worker's bucket "missing-file" is preserved on the block reason so
//     future classification still works.
//
// Privacy: this module never reads file contents -- only existence. It does not log
// file text, only the path and attempt count (see src/tool-loop-audit.js's privacy rule).
//
// ADR-0024 conformance: this is a trigger, not a poll. It runs only when an implement
// pass completes (an event), not on a timer. Principles 1 and 3.

const fs = require('fs');
const path = require('path');

// Named export so the limit is explicit and testable; the stalled-task worker's
// classification depends on the bucket name, not this number, but the number is the
// contract the worker's "still missing after LIMIT attempts" branch checks.
const LIMIT = 2;

// Regex extracted from src/adhoc-diff-sanity.js:355 -- the same shape the fact-checker
// uses to find file references in model output. Matches edit_file / write_file calls
// followed by a backtick-quoted path. Captures the path in group 1.
//
// Why this regex, not a simpler one: the model emits tool calls in structured form
// (function calls with named arguments), and the path is always the `path` argument
// inside backticks. A simpler regex would miss valid calls or match false positives.
const FILE_REF_RE = /\b(?:edit_file|write_file)\b[^\n]*?`([\w./@-]+\.\w+)`/gi;

/**
 * Extract referenced file paths from the agent's tool-call log and return those that
 * do not exist in the repo. Pure function: every read is fs.existsSync on repoRoot.
 *
 * @param {Array<{tool: string, args: {path: string}}>} toolCallLog - the agent's own
 *   tool-call log from runPlanWithTools' result (result.toolCallLog).
 * @param {string} repoRoot - the absolute path to the repo root (the worktree).
 * @returns {Array<string>} - repo-relative paths that were referenced but do not exist.
 */
function missingReferencedPaths(toolCallLog, repoRoot) {
  if (!Array.isArray(toolCallLog)) return [];
  if (!repoRoot || typeof repoRoot !== 'string') return [];

  const referencedPaths = new Set();
  for (const call of toolCallLog) {
    if (!call || typeof call !== 'object') continue;
    if (call.tool !== 'edit_file' && call.tool !== 'write_file') continue;
    const args = call.args || {};
    const filePath = typeof args.path === 'string' ? args.path : '';
    if (!filePath) continue;
    referencedPaths.add(filePath);
  }

  const missing = [];
  for (const filePath of referencedPaths) {
    const full = path.join(repoRoot, filePath);
    if (!fs.existsSync(full)) {
      missing.push(filePath);
    }
  }

  return missing.sort();
}

/**
 * Decide what to do given the missing paths and attempt count.
 *
 * @param {object} opts
 * @param {Array<string>} opts.missingPaths - paths that do not exist (from missingReferencedPaths).
 * @param {number} opts.attempts - how many repair attempts have been made so far (task.missingFileAttempts).
 * @param {number} opts.limit - the max attempts before blocking (default LIMIT).
 * @returns {{ action: 'advance' | 'verify' | 'block', missingPaths?: Array<string>, attempts?: number }}
 */
function decideMissingFileRepair({ missingPaths, attempts, limit }) {
  const missing = Array.isArray(missingPaths) ? missingPaths : [];
  const lim = typeof limit === 'number' ? limit : LIMIT;
  const att = typeof attempts === 'number' ? attempts : 0;

  if (missing.length === 0) {
    return { action: 'advance' };
  }

  if (att < lim) {
    return { action: 'verify', missingPaths: missing };
  }

  return { action: 'block', missingPaths: missing, attempts: att };
}

module.exports = {
  LIMIT,
  FILE_REF_RE,
  missingReferencedPaths,
  decideMissingFileRepair,
};
