// releaseDirtyCloneBlocks(repo, deps) -- releases apply-stage blocks caused by a dirty apply clone.
//
// deps (all injected, so this module does no I/O of its own):
//   listBlocked(): array of blocked task records
//   saveRecord(record): persists one updated record
//
// Only records whose repo matches `repo` AND whose blockedReason starts with
// DIRTY_CLONE_ERROR_PREFIX are touched. Each one is moved back to 'approved'
// (the apply-ready state the dirty-clone block was raised from) and the blocked*
// fields that review-task.js clears on unblock are removed. retryCount and any
// requeue counter are left unchanged. Other blocked reasons are not touched.
//
// Returns { released: [ids], skipped: n }.

const { DIRTY_CLONE_ERROR_PREFIX } = require('./git-runner.js');

const CLEARED_FIELDS = ['blockedReason', 'blockedStage', 'blockedLabel', 'blockedLabelQuotes', 'blockedAt'];

function releaseDirtyCloneBlocks(repo, deps) {
  const released = [];
  let skipped = 0;
  for (const record of deps.listBlocked()) {
    const recordRepo = record.repoRoot || record.repo;
    const reason = typeof record.blockedReason === 'string' ? record.blockedReason : '';
    if (recordRepo !== repo || !reason.startsWith(DIRTY_CLONE_ERROR_PREFIX)) {
      skipped++;
      continue;
    }
    record.status = 'approved';
    for (const field of CLEARED_FIELDS) delete record[field];
    deps.saveRecord(record);
    released.push(record.id);
  }
  return { released, skipped };
}

// sweepDirtyCloneBlocks(deps) -- runs releaseDirtyCloneBlocks for every repo whose apply
// hold is clean. Extra injected deps (no I/O here, no timers, no polling):
//   listRepos(): array of repo roots to sweep
//   isHeld(repo): true when the repo still has an apply hold (clone not yet clean)
// Idempotent: a released record no longer matches DIRTY_CLONE_ERROR_PREFIX, so a second
// run releases nothing.
// Returns { released: [ids], heldRepos: [repos] }.
function sweepDirtyCloneBlocks(deps) {
  const released = [];
  const heldRepos = [];
  for (const repo of deps.listRepos()) {
    if (deps.isHeld(repo)) {
      heldRepos.push(repo);
      continue;
    }
    released.push(...releaseDirtyCloneBlocks(repo, deps).released);
  }
  return { released, heldRepos };
}

module.exports = { releaseDirtyCloneBlocks, sweepDirtyCloneBlocks };
