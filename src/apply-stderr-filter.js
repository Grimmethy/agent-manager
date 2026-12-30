'use strict';

// Strips git housekeeping notices (auto-gc, 'git help gc', gc.log warnings) from
// apply stderr so the real apply error is what gets stored as blockedReason.

const HOUSEKEEPING_RE = /Auto packing the repository|git help gc|gc\.log/i;

function cleanApplyStderr(stderr, exitCode) {
  const kept = String(stderr || '')
    .split('\n')
    .filter((line) => line.trim() !== '' && !HOUSEKEEPING_RE.test(line));
  if (kept.length === 0) return `apply failed with no error text (exit ${exitCode})`;
  return kept.join('\n');
}

module.exports = { cleanApplyStderr };
