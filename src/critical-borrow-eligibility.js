'use strict';

// Pure eligibility check for borrowing a critical slot into a lane.
// No timers, no polling, no I/O: inputs come in as arguments, a boolean goes out.
//
// A slot with no taskClass (today's critical slots carry no class field)
// returns true, which keeps today's behaviour. A lane with no class allowlist
// (taskClasses not an array, e.g. null) claims any task.
function canLaneTakeCritical(laneTaskClasses, slot) {
  const taskClass = slot && slot.taskClass;
  if (taskClass === undefined || taskClass === null || taskClass === '') return true;
  if (!Array.isArray(laneTaskClasses)) return true;
  return laneTaskClasses.includes(taskClass);
}

module.exports = { canLaneTakeCritical };
