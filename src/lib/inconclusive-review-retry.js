'use strict';

// Bounded re-roll for an INCONCLUSIVE review block (blockedStage 'review' + reviewInconclusive:true, stamped by the grounding gates in local-draft.js and
// implement-critique.js). It is a gate flake, not a reviewer REJECT, so isReviewRejection() excludes it and reject-retry-check.js's entry gate used to skip
// it forever. Here the SAME draft goes back to queue/review/ (no redraft), counted in localRejectCount; at the cap a human gets it.

const fs = require('fs');
const path = require('path');
const { appendHistoryEvent } = require('../task-history.js');
const { hasDraft } = require('../rereview-task.js');
const { alreadyEscalatedSinceLastReadmission } = require('./reject-retry-check.js');

// The failed gate's own state. The draft (planResponse, implementResponse, rawDiff, ...) is kept.
const STALE_BLOCK_FIELDS = ['blockedReason', 'blockedStage', 'blockedAt', 'blockedLabel', 'blockedLabelQuotes', 'claimedAt', 'reviewInconclusive'];

function isInconclusiveReview(task) {
  return task.blockedStage === 'review' && task.reviewInconclusive === true;
}

function escalate({ task, name, filePath, needsClarificationDir, cap, move, onExhausted }) {
  const used = `${Number(task.localRejectCount) || 0}/${cap} retries used`;
  if (!needsClarificationDir) {
    if (Array.isArray(task.history) && task.history.some((h) => h.stage === 'exhausted')) return null;
    onExhausted();
    appendHistoryEvent(task, 'exhausted', used);
    fs.writeFileSync(filePath, JSON.stringify(task, null, 2));
    return 'exhausted';
  }
  if (alreadyEscalatedSinceLastReadmission(task)) return null;
  task.needsClarification = {
    reason: 'inconclusive-review',
    openQuestions: `The review of this draft stayed inconclusive and the retry cap was reached (${used}). Last gate result:\n\n${String(task.blockedReason || '(no reason recorded)')}\n\nDecide whether the draft is acceptable, should be redrafted, or should be dropped.`,
  };
  // Cleared so grounding-recheck-sweep.js (which also scans needs-clarification/) cannot pull the task back out from under the human.
  delete task.reviewInconclusive;
  onExhausted();
  appendHistoryEvent(task, 'exhausted', used);
  appendHistoryEvent(task, 'needs-clarification', 'escalated to a human: review stayed inconclusive and the retry cap was reached');
  fs.mkdirSync(needsClarificationDir, { recursive: true });
  move(path.join(needsClarificationDir, name));
  return 'exhausted';
}

// -> 'requeued' | 'exhausted' | null (not an inconclusive review, or nothing to do). `move(destPath)` writes the task there and removes the blocked file.
// `redraftDir` is only used for a record with no draft to review.
function handleInconclusiveReview({ task, name, filePath, reviewDir, redraftDir, needsClarificationDir, cap, move, onExhausted }) {
  if (!isInconclusiveReview(task) || task.needsClarification) return null;
  const retryCount = Number(task.localRejectCount) || 0;
  if (retryCount >= cap) return escalate({ task, name, filePath, needsClarificationDir, cap, move, onExhausted });

  const draftKept = hasDraft(task);
  const destDir = draftKept ? reviewDir : redraftDir;
  const destPath = path.join(destDir, name);
  if (draftKept && fs.existsSync(destPath)) return null;

  const reason = String(task.blockedReason || 'inconclusive review');
  if (draftKept) {
    // The reviewers see what the gate objected to (buildVerdictPrompt reads groundingWarnings).
    const warnings = Array.isArray(task.groundingWarnings) ? task.groundingWarnings : [];
    task.groundingWarnings = [...warnings, `an earlier automated gate was inconclusive: ${reason.slice(0, 250)}`].slice(-10);
    task.status = 'needs-review';
  } else {
    delete task.implementResponse;
    delete task.planResponse;
    delete task.rawDiff;
  }
  for (const field of STALE_BLOCK_FIELDS) delete task[field];
  task.localRejectCount = retryCount + 1;
  const route = draftKept ? 'draft kept, sent back to queue/review/' : 'no draft to review, requeued for a draft';
  appendHistoryEvent(task, 'review-inconclusive-retry', `attempt ${task.localRejectCount}/${cap}: ${route} (was: ${reason.slice(0, 160)})`);
  fs.mkdirSync(destDir, { recursive: true });
  move(destPath);
  return 'requeued';
}

module.exports = { isInconclusiveReview, handleInconclusiveReview };
