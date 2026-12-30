'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Checks that a freshly prepared adhoc worktree actually contains the plan's anchor files.
// Each anchor is a path relative to worktreeDir. A missing anchor means the worktree is
// not the repo the plan was written for, so the failure is not retryable.
// Pure filesystem read: synchronous existsSync per anchor, no writes, never throws.
function assertOwnsPlan({ worktreeDir, anchorPaths } = {}) {
  const anchors = Array.isArray(anchorPaths) ? anchorPaths : [];
  const missing = anchors.filter((a) => !fs.existsSync(path.join(worktreeDir, a)));
  if (missing.length === 0) return { ok: true };
  return { ok: false, nonRetryable: true, missing };
}

module.exports = { assertOwnsPlan };
