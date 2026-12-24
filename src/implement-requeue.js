'use strict';
// Pure requeue record for implement-pass stop-triggered requeues.
//
// Step 2 of 3: this module is new and nothing calls it yet. Step 3 moves the
// callers in src/agentic-draft-common.js over to it and removes the
// premature-tag path. No I/O, no timers, no environment reads, and the task
// passed in is never mutated: the caller persists the returned count.

const REQUEUE_LIMIT = 2;

/**
 * Build the record for one stop-triggered requeue.
 *
 * @param {{ task: object, tag: string, turnsUsed: number, keepWork?: boolean }} params
 *   turnsUsed is accepted for the signature but does not affect the output here.
 *   keepWork is true when the stop was early and the worktree must be kept.
 * @returns {{ count: number, limit: number, label: string, tag: string,
 *            keepWorktree: boolean, escalate: boolean }}
 */
function nextRequeueRecord({ task, tag, turnsUsed, keepWork } = {}) {
  if (task === null || typeof task !== 'object') {
    throw new TypeError('nextRequeueRecord: task must be an object');
  }
  const stored = task.continuation;
  const prior = Number.isInteger(stored) && stored >= 0 ? stored : 0;
  const count = prior + 1;
  return {
    count,
    limit: REQUEUE_LIMIT,
    label: `${count}/${REQUEUE_LIMIT}`,
    tag,
    keepWorktree: keepWork === true,
    escalate: count >= REQUEUE_LIMIT,
  };
}

module.exports = { nextRequeueRecord };
