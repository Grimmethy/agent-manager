// The browser copy of the needs-clarification reasons handled as a design decision. Loaded by index.html BEFORE queue-tab.js and task-detail-modal.js, which alias this global
// at load time (var QUEUE_TAB_DESIGN_DECISION_REASONS = DESIGN_DECISION_REASONS). The single source of truth is src/nc-reasons.js; python/dashboard/static/js/nc-reasons.test.js
// fails when this list differs from it.
//
// 2026-11-30: this file was missing. Three hubs (HUB0973, HUB0974, HUB0978) added the script tag and the two aliases on 2026-11-29 and none created the file, so the tag
// answered 404, both scripts stopped at their first line with "ReferenceError: DESIGN_DECISION_REASONS is not defined", and every function they define was gone: the
// Unmerged Branches tab showed its count and an empty list.
var DESIGN_DECISION_REASONS = ['design-decision', 'review-exhausted', 'decompose-plan-rejected', 'apply-failed'];
