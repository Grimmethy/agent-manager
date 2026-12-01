'use strict';

/**
 * stuck-list-sort.js - Sort stuck tasks by waiting count (descending).
 *
 * This module exports a pure function, sortStuckList, that sorts an array of
 * tasks by their waiting count (number of tasks waiting behind them) in
 * descending order. Tasks with equal waiting counts are sorted by creation
 * date (newest first) as a tiebreaker.
 *
 * This is computed on-demand (triggered by request) and does NOT use any
 * timers, setInterval, setTimeout re-arming, or cron schedules.
 *
 * Usage:
 *   const { sortStuckList } = require('./stuck-list-sort');
 *   const sorted = sortStuckList(tasks, calculateWaitingCount);
 *
 * @param {Array} tasks - Array of task objects (will not be mutated).
 * @param {Function} calculateWaitingCount - Function(taskId, allTasks) -> number.
 * @returns {Array} New sorted array of tasks.
 */

function sortStuckList(tasks, calculateWaitingCount) {
  if (!Array.isArray(tasks) || !tasks.length) {
    return [];
  }
  if (typeof calculateWaitingCount !== 'function') {
    return [...tasks];
  }

  // Build a copy to avoid mutating the input
  const sorted = [...tasks];

  sorted.sort((a, b) => {
    const countA = calculateWaitingCount(a.id, tasks);
    const countB = calculateWaitingCount(b.id, tasks);

    // Sort by waiting count descending (highest first)
    if (countB !== countA) {
      return countB - countA;
    }

    // Tiebreaker: creation date (newest first)
    const dateA = a.createdAt || a.created || 0;
    const dateB = b.createdAt || b.created || 0;
    if (dateB !== dateA) {
      return dateB - dateA;
    }

    // Final tiebreaker: id for stability
    return a.id.localeCompare(b.id);
  });

  return sorted;
}

module.exports = { sortStuckList };
