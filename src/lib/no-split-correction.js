'use strict';

// Decides whether a person's newest correction (task.priorCorrections) forbids the preliminary split.
// A correction that names a commit to apply, or asks to build the task whole, is a current instruction:
// the size check must not cut the work into pieces against it.

const { newestCorrection } = require('./prior-feedback-block.js');

const APPLY_COMMIT_RE = /\bapply\s+commit\s+[0-9a-f]{7,40}\b/i;
const BUILD_WHOLE_RE = /\bbuild\b[^.\n]{0,40}\bwhole\b/i;

// Request-text directives (task.promptContext.rawText). Anchored to the start of a line, so a
// directive quoted mid-sentence in a bug description does not match. Group 1 is set for the build branch.
const RAW_DIRECTIVE_RE = /^\s*(?:(build)\b[^.\n]{0,40}\bwhole\b|apply\s+commit\s+[0-9a-f]{7,40}\b)/im;

// Returns a reason string when the newest correction forbids a split, else null.
function noSplitReason(task) {
  if (!task || typeof task !== 'object') return null;
  const text = newestCorrection(task);
  if (text === null) {
    const raw = task.promptContext && task.promptContext.rawText;
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    const m = RAW_DIRECTIVE_RE.exec(raw);
    if (!m) return null;
    return m[1] !== undefined
      ? 'the request text asks to build the task whole'
      : 'the request text names a commit to apply';
  }
  if (APPLY_COMMIT_RE.test(text)) return 'the newest correction names a commit to apply';
  if (BUILD_WHOLE_RE.test(text)) return 'the newest correction asks to build the task whole';
  return null;
}

module.exports = { noSplitReason };
