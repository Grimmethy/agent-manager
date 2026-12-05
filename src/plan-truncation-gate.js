'use strict';

// plan-truncation-gate.js -- short-circuit gate for truncation-induced UNKNOWN hunk rejections.
//
// When a draft's hunk review contains "UNKNOWN" verdicts but the overall verdict claims
// "NO CORRECTNESS ISSUES", the reviewer has likely missed truncated hunks. This gate
// blocks such drafts before they reach the implement pass, preventing the 3× burn pattern
// where plan+implement+review all fail on the same UNKNOWN hunk issue.
//
// The gate keys on STRUCTURE (hunk lines with UNKNOWN in verdict position), not on the
// bare word "UNKNOWN" or "truncated" in prose. This protects legitimate cases where:
// - The task rawText mentions "UNKNOWN" or "truncated" in the ask
// - Code comments discuss UNKNOWN_VERDICT or truncation behavior
// - The reviewer correctly identifies UNKNOWN hunks and justifies them

const { logPipelineEvent } = require('./pipeline-history.js');

// Pattern: hunk label (with optional #), digits, separator, UNKNOWN in verdict position.
// Examples that MATCH:
//   "hunk #1: UNKNOWN"
//   "hunk 2 - UNKNOWN"
//   "Hunk 3:  UNKNOWN  "
// Examples that DON'T match:
//   "hunk 2: OK" (verdict is OK)
//   "UNKNOWN hunk in the draft" (prose, not structured)
//   "hunk 3: UNKNOWN_VERDICT" (word boundary after UNKNOWN)
const HUNK_UNKNOWN_RE = /hunk\s*#?\s*\d+\s*[:\-—–]+\s*UNKNOWN\b/i;

/**
 * Check draft text for the truncation-induced UNKNOWN hunk pattern.
 *
 * @param {string} draftText - The draft text to check
 * @returns {{ blocked: boolean, lines: string[] }}
 *   blocked: true if the pattern is detected
 *   lines: array of matching hunk lines (for error reporting)
 */
function checkUnknownHunks(draftText) {
  if (typeof draftText !== 'string' || draftText.length === 0) {
    return { blocked: false, lines: [] };
  }

  // Must have BOTH conditions:
  // 1. The literal "NO CORRECTNESS ISSUES" (case-insensitive)
  // 2. At least one hunk line with UNKNOWN in verdict position
  const hasNoIssues = /NO CORRECTNESS ISSUES/i.test(draftText);
  if (!hasNoIssues) {
    return { blocked: false, lines: [] };
  }

  const lines = draftText.split('\n').filter((line) => HUNK_UNKNOWN_RE.test(line));
  if (lines.length === 0) {
    return { blocked: false, lines: [] };
  }

  return { blocked: true, lines };
}

/**
 * Apply the UNKNOWN hunk gate. Returns null if the draft passes, or a blocked outcome.
 *
 * @param {Object} params
 * @param {string} params.draftText - The draft text to check
 * @param {string} params.taskId - The task ID being processed
 * @param {string} params.pipelineDir - The pipeline directory for logging
 * @param {Function} [params.log=logPipelineEvent] - Log function (default: logPipelineEvent)
 * @returns {null | { outcome: 'blocked', blockedReason: string }}
 */
function applyUnknownHunkGate({ draftText, taskId, pipelineDir, log } = {}) {
  const logFn = log || logPipelineEvent;
  const { blocked, lines } = checkUnknownHunks(draftText);

  if (!blocked) {
    return null;
  }

  // Log the gate event for audit trail (before blocking, so we record the attempt)
  try {
    logFn(pipelineDir, 'truncation-gate', {
      taskId,
      lines,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    // Best-effort logging -- must not break the gate
    console.error(`[plan-truncation-gate] failed to log event: ${err.message}`);
  }

  // Reason must NOT contain "truncated" to avoid classifyOutcome mapping it to 'degenerate'
  const blockedReason = `unverified hunk(s): ${lines.join(' | ')}`;

  return {
    outcome: 'blocked',
    blockedReason,
  };
}

module.exports = {
  checkUnknownHunks,
  applyUnknownHunkGate,
  HUNK_UNKNOWN_RE,
};
