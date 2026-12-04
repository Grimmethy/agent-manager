'use strict';

// Lane scope predicate: does `task` match the lane's scope constraints?
//
// Scope constraints come from two lane fields (lanes.json):
//   projects           -- an allowlist of project labels the lane may claim
//   raisedFromPrefix   -- an allowlist of prefixes the task's raisedFrom must start with
//
// And from the claim tick's opts:
//   raisedFromPrefix   -- a caller-supplied prefix allowlist (used when the lane
//                         itself has no raisedFromPrefix but the tick wants to
//                         restrict by raisedFrom anyway)
//
// Rules:
//   * A task is exempt when pinned to this instance (pinnedWorker === instanceId).
//   * If the lane has no scope constraints at all (no projects, no
//     raisedFromPrefix, no opts raisedFromPrefix), every task matches.
//   * When constraints exist, both `project` and `raisedFrom` must be present on
//     the task; missing either means the task does not match.
//   * The lane's projects (if set) must contain `project` exactly.
//   * The lane's raisedFromPrefix (or opts raisedFromPrefix, if the lane has none)
//     must have an entry the task's raisedFrom starts with.
//
// Pure function, no I/O. Returns true/false.
function taskMatchesScope({ scopeLane, task, instanceId, raisedFromPrefix, project }) {
  if (!scopeLane || !task || typeof task !== 'object') return true;
  // Pinned to this instance: exempt from scope filtering entirely.
  if (task.pinnedWorker === instanceId) return true;

  const hasConstraints = !!(scopeLane.projects && scopeLane.projects.length > 0) ||
                         !!(scopeLane.raisedFromPrefix && scopeLane.raisedFromPrefix.length > 0) ||
                         !!(raisedFromPrefix && raisedFromPrefix.length > 0);
  if (!hasConstraints) return true;

  const taskProject = project;
  const taskRaisedFrom = task.raisedFrom;

  // Both fields must be present when constraints exist.
  if (!taskProject || !taskRaisedFrom) return false;

  // Projects allowlist: lane's projects (if set) must contain the task's project exactly.
  if (scopeLane.projects && scopeLane.projects.length > 0 && !scopeLane.projects.includes(taskProject)) {
    return false;
  }

  // raisedFrom prefix allowlist: lane's raisedFromPrefix wins; fall back to opts.
  const prefixes = (scopeLane.raisedFromPrefix && scopeLane.raisedFromPrefix.length > 0)
    ? scopeLane.raisedFromPrefix
    : (raisedFromPrefix || []);
  if (prefixes.length > 0 && !prefixes.some((p) => typeof p === 'string' && taskRaisedFrom.startsWith(p))) {
    return false;
  }

  return true;
}

// Determine the reason a task was skipped by the scope filter. Pure, for onSkip callbacks.
function scopeSkipReason({ scopeLane, task, raisedFromPrefix, project }) {
  if (!scopeLane || !task || typeof task !== 'object') return 'scope-match';
  const taskProject = project;
  const taskRaisedFrom = task && task.raisedFrom;
  if (!taskProject || !taskRaisedFrom) return 'scope-raisedfrom-missing';
  if (scopeLane.projects && scopeLane.projects.length > 0 && !scopeLane.projects.includes(taskProject)) {
    return 'scope-project-mismatch';
  }
  const prefixes = (scopeLane.raisedFromPrefix && scopeLane.raisedFromPrefix.length > 0)
    ? scopeLane.raisedFromPrefix
    : (raisedFromPrefix || []);
  if (prefixes.length > 0 && !prefixes.some((p) => typeof p === 'string' && taskRaisedFrom.startsWith(p))) {
    return 'scope-raisedfrom-mismatch';
  }
  return 'scope-match';
}

module.exports = { taskMatchesScope, scopeSkipReason };
