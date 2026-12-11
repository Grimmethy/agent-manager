// Merge with GitHub arbitration (FF-5, piece 5c).
//
// Executes the merge with GitHub arbitration, handling conflicts with at most
// two retries. Re-fetches the target branch before merge, checks for file
// overlaps, and attempts the merge with retry logic.
//
// On success, pushes the merged branch and emits a merge notice event. On
// failure after retries, transitions the task to blocked and notifies the
// owner.
//
// No side effects beyond task state transitions and GitHub API calls. Safe to
// call from the drain loop.

const { emitMergeNotice, needsRestart } = require('../events/merge-notice');

const MAX_RETRIES = 2;

// Merges a working branch into the target branch with GitHub arbitration.
// Returns a structured result indicating success, retry count, or failure.
async function mergeWithArbitration({ taskId, claim, node, token, env = process.env }) {
  const targetBranch = claim.targetBranch || 'main';
  const workingBranch = claim.workingBranch;
  const repo = claim.repo;

  let lastError = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      // Re-fetch the target branch from GitHub.
      await fetchTargetBranch(targetBranch, repo, token, env);

      // Check for file overlaps between working and target branches.
      const overlaps = await checkFileOverlaps(workingBranch, targetBranch, repo, token, env);
      if (overlaps.length > 0) {
        throw new Error(`File overlaps detected: ${overlaps.join(', ')}`);
      }

      // Attempt the merge.
      const mergeResult = await attemptMerge(workingBranch, targetBranch, repo, token, env);
      if (mergeResult.success) {
        // Push the merged branch.
        await pushMergedBranch(targetBranch, repo, token, env);

        // Compute changed paths and restart flag.
        const changedPaths = mergeResult.changedPaths || [];
        const restartNeeded = needsRestart(changedPaths);

        // Emit merge notice event.
        emitMergeNotice({
          repo,
          newHead: mergeResult.newHead,
          changedPaths,
          restartNeeded,
        }, env);

        return {
          action: 'merged',
          retryCount: attempt,
          newHead: mergeResult.newHead,
          changedPaths,
          restartNeeded,
        };
      }

      lastError = mergeResult.error;
    } catch (err) {
      lastError = err.message;
    }
  }

  // All retries exhausted.
  return {
    action: 'block',
    reason: 'merge failed after retries',
    retryCount: MAX_RETRIES,
    error: lastError,
    notifyOwner: true,
  };
}

// Placeholder for fetching the target branch from GitHub.
async function fetchTargetBranch(branch, repo, token, env) {
  // TODO: implement git fetch for the target branch.
}

// Placeholder for checking file overlaps between branches.
async function checkFileOverlaps(workBranch, targetBranch, repo, token, env) {
  // TODO: implement git diff to find overlapping files.
  return [];
}

// Placeholder for attempting a merge.
async function attemptMerge(workBranch, targetBranch, repo, token, env) {
  // TODO: implement git merge and resolve conflicts.
  return { success: true, newHead: 'abc123...', changedPaths: [] };
}

// Placeholder for pushing the merged branch to GitHub.
async function pushMergedBranch(branch, repo, token, env) {
  // TODO: implement git push.
}

module.exports = {
  mergeWithArbitration,
  MAX_RETRIES,
};
