'use strict';

/**
 * waiting-count.js - Compute how many tasks wait behind a prerequisite.
 *
 * This module exports a single pure function, calculateWaitingCount, that
 * returns the number of tasks whose dependentsDirect field includes the
 * given prerequisiteId. It is computed on-demand (triggered by request)
 * and does NOT use any timers, setInterval, setTimeout re-arming, or cron
 * schedules.
 *
 * Usage:
 *   const { calculateWaitingCount } = require('./waiting-count');
 *   const count = calculateWaitingCount('HUB0001', allTasks);
 *
 * @param {string} prerequisiteId - The task id to count dependents for.
 * @param {Array} allTasks - Array of task objects, each with id and dependentsDirect.
 * @returns {number} Count of tasks that directly depend on the prerequisite.
 */

function calculateWaitingCount(prerequisiteId, allTasks) {
  if (!prerequisiteId || !Array.isArray(allTasks)) {
    return 0;
  }

  let count = 0;
  for (const task of allTasks) {
    if (!task || typeof task !== 'object') {
      continue;
    }
    const dependents = task.dependentsDirect;
    if (Array.isArray(dependents) && dependents.includes(prerequisiteId)) {
      count++;
    }
  }
  return count;
}

module.exports = { calculateWaitingCount };
