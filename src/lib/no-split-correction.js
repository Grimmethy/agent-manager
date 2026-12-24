'use strict';

// Decides whether a person's newest correction (task.priorCorrections) forbids the preliminary split.
// A correction that names a commit to apply, or asks to build the task whole, is a current instruction:
// the size check must not cut the work into pieces against it.

const { newestCorrection } = require('./prior-feedback-block.js');

const APPLY_COMMIT_RE = /\bapply\s+commit\s+[0-9a-f]{7,40}\b/i;
const BUILD_WHOLE_RE = /\bbuild\b[^.\n]{0,40}\bwhole\b/i;

// Returns a reason string when the newest correction forbids a split, else null.
function noSplitReason(task) {
  if (!task || typeof task !== 'object') return null;
  const text = newestCorrection(task);
  if (text === null) return null;
  if (APPLY_COMMIT_RE.test(text)) return 'the newest correction names a commit to apply';
  if (BUILD_WHOLE_RE.test(text)) return 'the newest correction asks to build the task whole';
  return null;
}

module.exports = { noSplitReason };
