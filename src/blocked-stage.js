'use strict';

// Pure helpers for the blockedStage marker on a task object. No filesystem or version-control access.
// Each function returns a new object and never mutates its input.
// decideApplyRetry lives in src/apply-retry-check.js, not here.

function stampBlockedStage(task, stage) {
  return { ...task, blockedStage: stage };
}

function clearBlockedStage(task) {
  const { blockedStage, ...rest } = task;
  return rest;
}

module.exports = { stampBlockedStage, clearBlockedStage };
