'use strict';

// Manager hands work to developers in order (FF-26).
// Given the ranked pending list and one free lane, pick the first task whose dependsOn entries are all
// merged, using the existing dependency gate (isDependencySatisfied in task-sources.js). This is a pure
// decision: it writes no queue state of its own (the gate may stamp mergedAt on a trailer-merged done
// record, which is existing behaviour). There is no timer: the claim path calls it when a lane asks for work.

const { isDependencySatisfied } = require('./task-sources.js');

// rankedPending: [{ taskId, dependsOn }] in claim order (highest-ranked first).
// Returns { taskId, lane } for the first eligible task, or null when there is no free lane or nothing eligible.
function pickAssignment({ pipelineDir, freeLane, rankedPending, cache } = {}) {
  if (!freeLane || !Array.isArray(rankedPending) || rankedPending.length === 0) return null;
  const depCache = cache || new Map();
  for (const item of rankedPending) {
    if (!item || !item.taskId) continue;
    const deps = Array.isArray(item.dependsOn) ? item.dependsOn : [];
    if (deps.every((depId) => isDependencySatisfied(pipelineDir, depId, depCache))) {
      return { taskId: item.taskId, lane: freeLane };
    }
  }
  return null;
}

module.exports = { pickAssignment };
