'use strict';

const fs = require('fs');
const path = require('path');
const { appendHistoryEvent } = require('../task-history.js');
const { fileGhostDebt } = require('../ghost-debt.js');
const { alreadyEscalatedSinceLastReadmission, isStructurallyOversizedDraftFailure } = require('./reject-retry-check.js');

// A structurally-oversized draft-call failure: the mechanism that stamped it
// (local-worker.sh) already knows a blind retry would just reproduce the identical
// turn-exhaustion timeout, so this always needs a human decompose/scope decision.
// reject-retry-check.js calls this before classifyBlockedTask so its generic non-retryable escalation
// (built for a different set of categories, and keyed on blockedReason text this
// shape wouldn't reliably match anyway) cannot pre-empt this specific, better-
// targeted one -- same discipline as its invalidPremiseBeforeCheckExisted check.
// -> true when the task was escalated (`move(destPath)` wrote it there and removed the blocked file).
function escalateOversizedDraft({ task, name, needsClarificationDir, ghostRoot, move }) {
  if (!isStructurallyOversizedDraftFailure(task) || !needsClarificationDir) return false;
  if (alreadyEscalatedSinceLastReadmission(task)) return false;
  task.needsClarification = {
    reason: 'design-decision',
    openQuestions: `A draft attempt ran out of turns twice in a row on the very first pass -- the task is likely too large for one pass:\n\n${String(task.blockedReason || '')}\n\nDecide whether to split this into smaller sub-tasks (and how), or narrow the scope.`,
  };
  appendHistoryEvent(task, 'needs-clarification', 'escalated immediately -- structurally-oversized draft-call failure, a blind retry cannot differ');
  if (ghostRoot) fileGhostDebt({ task, reasonText: task.blockedReason, site: 'reject-retry-check:structurally-oversized-draft-failure', pipelineDir: ghostRoot });
  fs.mkdirSync(needsClarificationDir, { recursive: true });
  move(path.join(needsClarificationDir, name));
  return true;
}

module.exports = { escalateOversizedDraft };
