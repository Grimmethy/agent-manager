'use strict';

// Pipeline entry point (HUB1181 2/2).
//
// This module wires the diff-application module into the existing pipeline by exposing
// the task-executor and diff-application modules. The pipeline (apply-task.js) imports
// from this entry point to get access to the conflict-aware task execution flow.
//
// Usage in the pipeline:
//   const { executeTask } = require('./pipeline/index.js');
//   const result = await executeTask(task, worktreePath);
//   if (result.success) {
//     // complete the task
//   } else {
//     // record conflict details in task status, trigger rebase logic
//   }

const { executeTask } = require('./task-executor.js');
const { applyDiff, parseConflictDetails } = require('./diff-application.js');

module.exports = {
  executeTask,
  applyDiff,
  parseConflictDetails,
};
