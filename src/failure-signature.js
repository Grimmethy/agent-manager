'use strict';

// Failure-signature bucket key and specific blocker messages for the escalation gate.
// Both functions are pure: no file, network, or model access.

const BLOCKER_MESSAGES = {
  'layout-mismatch': 'The acceptance criteria describe a layout the current code does not produce. Reconcile the criteria with the real layout before redrafting.',
  'missing-data-source': 'The task needs a data source that is not available to the pipeline. A human must supply or point to it before any attempt can succeed.',
  'unresolved-design': 'The task depends on a design decision that is still open. A human must choose the approach before redrafting.',
  other: 'The attempt was blocked for a reason the classifier could not name. Read the blocker text and address it directly.',
};

// The key includes blockerCategory, so distinct categories form distinct buckets.
// JSON encoding avoids delimiter collisions between state and category.
function bucketKey({ state, blockerCategory } = {}) {
  return JSON.stringify([state == null ? null : String(state), blockerCategory == null ? null : String(blockerCategory)]);
}

// Returns a specific message for the category. An unknown category falls back to the
// 'other' message. A non-empty conflictingCriterion is named in the message.
function blockerMessage(category, conflictingCriterion) {
  const base = Object.prototype.hasOwnProperty.call(BLOCKER_MESSAGES, category)
    ? BLOCKER_MESSAGES[category]
    : BLOCKER_MESSAGES.other;
  const criterion = typeof conflictingCriterion === 'string' ? conflictingCriterion.trim() : '';
  return criterion ? `${base} Conflicting criterion: "${criterion}".` : base;
}

module.exports = { bucketKey, blockerMessage };
