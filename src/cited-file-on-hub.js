'use strict';

// Does a file cited by a decompose sub-task exist on the task's stacked hub branch?
// A sub-task stacked on a sibling's branch may cite a file that only that sibling's
// branch has yet. A missing-file decision made against the shared checkout alone would
// wrongly call such a file absent, so the premise check asks the hub ref as well.
//
// Returns false when the task is not stacked, and returns false on ANY lookup error so
// callers fall back to their existing behaviour.

const { resolveGroundingRef, resolveAtRef } = require('./stacked-grounding.js');

function citedFileOnHub(task, repoRoot, relPath) {
  if (!task?.stacked?.branch) return false;
  try {
    const ref = resolveGroundingRef(task, repoRoot);
    if (!ref) return false;
    return Boolean(resolveAtRef(repoRoot, ref, relPath));
  } catch {
    return false;
  }
}

module.exports = { citedFileOnHub };
