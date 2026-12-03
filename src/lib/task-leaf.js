'use strict';

// task-leaf.js -- shared confirmed-atomic-leaf predicate. Pure: no requires, so both the
// local write pass (local-agentic-write-draft.js leafDecomposeLocked) and the preliminary
// size gate (lib/draft-context.js runPreliminaryDecomposeGate) can import it without a cycle.

// A task carrying promptContext.decomposedFrom was itself split off a larger feature by a
// prior decompose pass; one carrying rescopedFromDecompose was re-scoped down to a single
// sub-task the model proposed. Either way it is a confirmed-atomic leaf -- offering it the
// "decompose / too large" escape hatch (which it then over-picks and dead-ends on) is
// exactly wrong.
function isLeafTask(task) {
  const ctx = (task && task.promptContext) || {};
  return !!(ctx.decomposedFrom || (task && task.rescopedFromDecompose));
}

module.exports = { isLeafTask };
