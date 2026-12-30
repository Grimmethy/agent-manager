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
//
// JS -> Python bridge (decided 2026-11-29, HUB0983 1/2): this module stays the single source of truth. Python gets the list from a committed JSON export,
// src/nc-reasons.json (a bare array of the DESIGN_DECISION_REASONS strings), which task_anywhere_1_more.py reads ONCE at import (json.load, path resolved from __file__)
// into the tuple NC_DESIGN_DECISION_REASONS. No Node subprocess, no poll, no per-request read. The browser files (queue-tab.js, task-detail-modal.js) already alias the shared list themselves (NC_DESIGN_DECISION_REASONS = DESIGN_DECISION_REASONS) and are not part of this bridge.
// Regenerate the export with:
//   node -e "require('fs').writeFileSync('src/nc-reasons.json', JSON.stringify(require('./src/nc-reasons.js').DESIGN_DECISION_REASONS, null, 2) + '\n')"
// Drift is caught by src/nc-reasons.test.js.
// Hand-off to HUB0983 2/2: create src/nc-reasons.json; in src/nc-reasons.test.js add an assertion that the parsed JSON deepEquals DESIGN_DECISION_REASONS and replace the Python
// regex branch (the NC_DESIGN_DECISION_REASONS = (...) literal match stops matching once the literal is gone) with a check that the Python file loads that JSON; keep the
// 'in NC_DESIGN_DECISION_REASONS' use-site check. Test 3 ('the dashboard copies of the list equal DESIGN_DECISION_REASONS') already fails because queue-tab.js no longer holds a literal
// list (its var NC_DESIGN_DECISION_REASONS is an alias); 2/2 must drop or rewrite that queue-tab.js branch as well.
// Naming: the task contract says DESIGN_DECISION_REASONS in queue-tab.js and Python, but the tests pin NC_DESIGN_DECISION_REASONS there; keep the NC_ names.
// Pure: no file access, no timers.

const DESIGN_DECISION = 'design-decision';
const EXHAUSTION_REASONS = Object.freeze(['review-exhausted', 'decompose-plan-rejected', 'apply-failed']);
const DESIGN_DECISION_REASONS = Object.freeze([DESIGN_DECISION, ...EXHAUSTION_REASONS]);

const isExhaustionReason = (reason) => EXHAUSTION_REASONS.includes(reason);
const isDesignDecisionReason = (reason) => DESIGN_DECISION_REASONS.includes(reason);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DESIGN_DECISION, EXHAUSTION_REASONS, DESIGN_DECISION_REASONS, isExhaustionReason, isDesignDecisionReason };
}
