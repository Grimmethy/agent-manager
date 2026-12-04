'use strict';

// Task executor module for the pipeline (HUB1181 2/2).
//
// This module integrates the diff-application module into the existing pipeline by
// providing a task-execution function that:
//   1. Calls applyDiff() with the task's patch and the scratch worktree path.
//   2. On success: marks the task as completed.
//   3. On conflict (applyDiff returns success:false): records the structured conflict
//      details (filePath, hunkStartLine) in the task status and triggers rebase logic
//      instead of immediately marking the task as blocked.
//
// The rebase logic is handled internally by applyDiff (which tries 3-way merge as a
// fallback), so the task-executor's job is to interpret the result and update the
// task status accordingly.

const { applyDiff, parseConflictDetails } = require('./diff-application.js');

// Execute a task's patch application with conflict-aware routing.
//
// @param {object} task - The task record (must have .id, .implementResponse, .worktreePath).
// @param {string} worktreePath - Absolute path to the scratch worktree.
// @returns {Promise<{success: boolean, conflict?: {filePath: string, hunkStartLine: number}}>}
//   - On success: { success: true }
//   - On conflict: { success: false, conflict: { filePath, hunkStartLine } }
//   - The conflict details are also recorded in the task status (via side effect on task object).
async function executeTask(task, worktreePath) {
  if (!task || !task.id) {
    throw new Error('executeTask: task must have an id');
  }
  if (!worktreePath || typeof worktreePath !== 'string') {
    throw new Error('executeTask: worktreePath must be a string');
  }

  // Extract the diff from the task's implementResponse. The response may be a JSON
  // object with a `diff` field, or a raw string diff.
  let diff;
  if (typeof task.implementResponse === 'string') {
    try {
      const parsed = JSON.parse(task.implementResponse);
      diff = parsed.diff || parsed.patch || task.implementResponse;
    } catch {
      diff = task.implementResponse;
    }
  } else if (task.implementResponse && typeof task.implementResponse === 'object') {
    diff = task.implementResponse.diff || task.implementResponse.patch;
  }

  if (!diff || typeof diff !== 'string' || !diff.trim()) {
    return { success: false, conflict: { filePath: null, hunkStartLine: null } };
  }

  // Call the diff-application module.
  const result = applyDiff(diff, worktreePath);

  if (result.success) {
    // Patch applied successfully (possibly via 3-way rebase fallback).
    return { success: true };
  }

  // Patch failed. If applyDiff already returned structured conflict details, use them.
  // Otherwise, parse the stderr to extract conflict details.
  let conflict = result;
  if (!result.filePath && !result.hunkStartLine && result.stderr) {
    const parsed = parseConflictDetails(result.stderr);
    if (parsed) {
      conflict = {
        filePath: parsed.filePath,
        hunkStartLine: parsed.hunkStartLine,
      };
    }
  }

  // Record conflict details in the task status (side effect on task object).
  // The task status is updated so downstream pipeline stages (e.g., the dashboard)
  // can see the conflict and potentially trigger manual intervention.
  if (task.status) {
    task.status.conflict = conflict;
    task.status.rebaseAttempted = true;
  }

  return { success: false, conflict };
}

module.exports = { executeTask };
