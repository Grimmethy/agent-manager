'use strict';

// The needs-clarification reasons that mean "a person may have to decide": the original 'design-decision' label and the exhaustion labels that say WHY the pipeline
// stopped instead of posing as a question (2026-11-28: about 275 of 983 parked records read 'design-decision' although the site that parked them knew the cause).
//
//   review-exhausted         every redraft was rejected by review and the blocked-task classifier had no category for the rejection (src/reject-retry-check.js handleExhaustion)
//   decompose-plan-rejected  the decompose plan was rejected by review until its retries ran out (src/reject-retry-check.js)
//   apply-failed             an approved diff kept failing to apply through its automatic redrafts (src/apply-retry-check.js)
//
// Every reader that used to compare the reason with the literal 'design-decision' asks isDesignDecisionReason instead, so a record carrying one of the exhaustion labels is
// handled exactly as the same record was when it carried 'design-decision'. The dashboard keeps its own copies of the list (the global NC_DESIGN_DECISION_REASONS in
// python/dashboard/static/js/queue-tab.js, which task-detail-modal.js reads too, and python/dashboard/routes/task_anywhere_1_more.py); src/nc-reasons.test.js fails when a copy differs from this one.
// Pure: no file access, no timers.

const DESIGN_DECISION = 'design-decision';
const EXHAUSTION_REASONS = Object.freeze(['review-exhausted', 'decompose-plan-rejected', 'apply-failed']);
const DESIGN_DECISION_REASONS = Object.freeze([DESIGN_DECISION, ...EXHAUSTION_REASONS]);

const isExhaustionReason = (reason) => EXHAUSTION_REASONS.includes(reason);
const isDesignDecisionReason = (reason) => DESIGN_DECISION_REASONS.includes(reason);

module.exports = { DESIGN_DECISION, EXHAUSTION_REASONS, DESIGN_DECISION_REASONS, isExhaustionReason, isDesignDecisionReason };
