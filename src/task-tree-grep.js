'use strict';

// Shared helper for checking whether a token exists in a task's context. For stacked
// tasks (those with a hub branch), it greps both the hub branch and master. For
// non-stacked tasks, it greps only master.
//
// Used by: src/adhoc-diff-sanity.js Check B (instead of fetchForQueries directly).
//
// The "task tree" in the filename refers to the git object database: a stacked task's
// context includes its sibling's commits on the shared hub branch, not just the current
// working tree. Non-stacked tasks only have master in their context.

const { execFileSync } = require('child_process');

// Check if a token exists in the given ref of the repo at repoRoot.
// Returns true if git grep finds at least one match.
function tokenExistsInRef(repoRoot, ref, token) {
  try {
    const result = execFileSync(
      'git',
      ['grep', '-q', '--', token, ref],
      { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }
    );
    return true;
  } catch (err) {
    // git grep exits 1 when no matches found, exits 2 on error
    return false;
  }
}

// Check if a token exists in a task's context.
// - For stacked tasks (task.stacked.branch exists): greps both the hub branch and master
// - For non-stacked tasks: greps only master
// Returns boolean.
function tokenExistsInTaskContext(token, task) {
  if (!token || typeof token !== 'string') return false;
  if (!task || typeof task !== 'object') return false;

  const repoRoot = task.repoRoot || process.cwd();
  const isStacked = task.stacked && task.stacked && task.stacked.branch;

  if (isStacked) {
    // For stacked tasks, check both the hub branch and master
    const hubBranch = task.stacked.branch;
    return tokenExistsInRef(repoRoot, hubBranch, token) || tokenExistsInRef(repoRoot, 'master', token);
  } else {
    // For non-stacked tasks, check only master
    return tokenExistsInRef(repoRoot, 'master', token);
  }
}

module.exports = { tokenExistsInTaskContext };
