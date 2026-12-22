'use strict';

// Structured failure for a stacked-branch rebuild that cannot be applied cleanly.
// It carries the task id, the failing step, the conflicting paths and the rescue branch,
// so callers do not have to parse a flattened string to recover them.
class StackedRebuildFailure extends Error {
  constructor({ taskId, step, conflictingPaths, rescueBranch } = {}) {
    const paths = Array.from(conflictingPaths ?? []);
    const pathText = paths.length
      ? `conflicting paths: ${paths.join(', ')}`
      : 'no conflicting paths reported';
    const rescueText = rescueBranch ? ` (old tip kept on ${rescueBranch})` : '';
    super(`stacked rebuild for ${taskId} failed at ${step}: ${pathText}${rescueText}`);
    this.name = 'StackedRebuildFailure';
    this.taskId = taskId ?? null;
    this.step = step ?? null;
    this.conflictingPaths = paths;
    this.rescueBranch = rescueBranch ?? null;
  }
}

module.exports = { StackedRebuildFailure };
