'use strict';

const { reasonFor } = require('./unclaimed-reason.js');
const { isDependencySatisfied, isSoftDependencySatisfied } = require('./task-sources.js');
const { unmetPrerequisiteHubs } = require('./hub-prerequisites.js');
const derivedGate = require('./derived-gate.js');

/**
 * Compute the claim evaluation pool state for a task.
 *
 * This is the single place that recomputes unclaimedReason. It checks all
 * claim gates in order (dependency, lane eligibility, IO hold, paused,
 * premium ordering) and returns the first blocking reason, or null if the
 * task is claimable.
 *
 * The result is stored in task.unclaimedReason so downstream code reads
 * the stored value, not the function. This avoids redundant computation
 * and ensures consistency across the claim path.
 *
 * @param {object} task - The task record.
 * @param {object} options - Options for the computation.
 * @param {string} options.pipelineDir - The pipeline directory.
 * @param {string} options.dir - The queue directory ('adhoc' or 'derived').
 * @param {Map} [options.hubKeyCache] - Optional cache for hub key lookups.
 * @param {object} [options.hubOrder] - Optional hub order hook.
 * @param {object} [options.derivedHoldIndex] - Optional derived gate index (for 'derived' dir only).
 * @returns {{claimed: boolean, dependencyUnmet?: boolean, laneNotAllowed?: boolean, ioHeld?: boolean, paused?: boolean, premiumRotating?: boolean}} The computed pool state.
 */
function computePoolState(task, options) {
  const { pipelineDir, dir, hubKeyCache, hubOrder, derivedHoldIndex: derivedHoldIndexOpt } = options;

  // 1. Dependency gate: dependsOn
  if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
    const unmet = task.dependsOn.filter((depId) => !isDependencySatisfied(pipelineDir, depId));
    if (unmet.length > 0) {
      return { claimed: false, dependencyUnmet: true };
    }
  }

  // 2. Dependency gate: prerequisiteHubs
  if (unmetPrerequisiteHubs(pipelineDir, task).length > 0) {
    return { claimed: false, dependencyUnmet: true };
  }

  // 3. Dependency gate: softDependsOn
  if (Array.isArray(task.softDependsOn) && task.softDependsOn.length > 0) {
    const unmet = task.softDependsOn.filter((depId) => !isSoftDependencySatisfied(pipelineDir, depId));
    if (unmet.length > 0) {
      return { claimed: false, dependencyUnmet: true };
    }
  }

  // 4. Lane eligibility: hub sibling holds
  if (hubOrder && hubOrder.siblingHolds(pipelineDir, task)) {
    return { claimed: false, laneNotAllowed: true };
  }

  // 5. IO hold: derived gate (only for derived directory)
  if (dir === 'derived') {
    const derivedHoldIndex = derivedHoldIndexOpt || derivedGate.openTaskIndex(pipelineDir);
    if (derivedGate.isHeld(task, derivedHoldIndex).held) {
      return { claimed: false, ioHeld: true };
    }
  }

  // No blocking rules -- task is claimable
  return { claimed: true };
}

/**
 * Compute and store the unclaimed reason for a task.
 *
 * This is the single place that recomputes unclaimedReason. It calls
 * computePoolState to get the pool state, then calls reasonFor to get
 * the unclaimed reason, and stores the result in task.unclaimedReason.
 *
 * @param {object} task - The task record (modified in place).
 * @param {object} options - Options for computePoolState.
 * @returns {{code: string, text: string}|null} The unclaimed reason, or null if the task is claimable.
 */
function computeUnclaimedReason(task, options) {
  const poolState = computePoolState(task, options);
  const unclaimedReason = reasonFor(task, poolState);
  task.unclaimedReason = unclaimedReason;
  return unclaimedReason;
}

module.exports = { computePoolState, computeUnclaimedReason };
