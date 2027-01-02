'use strict';

// Retry hand-off module. Orchestrates presenceCheck → decideRetry → record write.
// Runs presenceCheck and then decideRetry before the plan executes. Writes the
// Outcome line and any escalation to the task record through the injected writer.
// On error, writes the error to the record and leaves state unchanged.

const { presenceCheck } = require('./plan-presence.js');
const { decideRetry } = require('./retry-decision.js');
const { buildEscalation } = require('./escalation-record.js');

function handOffRetry(task, deps) {
  if (!task || typeof task !== 'object') {
    throw new TypeError('task is required');
  }
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('deps is required');
  }
  const { search, writer } = deps;
  if (typeof search !== 'function') {
    throw new TypeError('deps.search must be a function');
  }
  if (!writer || typeof writer.writeOutcome !== 'function') {
    throw new TypeError('deps.writer must have a writeOutcome function');
  }

  try {
    // Run presenceCheck
    const presence = presenceCheck(task.targets, { search });

    // Run decideRetry
    const result = decideRetry({
      presence,
      goalPatterns: task.goalPatterns,
      planDirectory: task.planDirectory,
      editCount: task.editCount || 0,
      blockers: task.blockers || [],
    });

    // Write Outcome line
    writer.writeOutcome(task, result.outcome);

    // Write escalation if present
    if (result.escalation) {
      writer.writeEscalation(task, result.escalation);
    }

    return result;
  } catch (err) {
    // Write error to record and leave state unchanged
    if (writer && typeof writer.writeError === 'function') {
      try {
        writer.writeError(task, err);
      } catch {
        // If error write fails, we still propagate the original error
      }
    }
    throw err;
  }
}

module.exports = { handOffRetry };
