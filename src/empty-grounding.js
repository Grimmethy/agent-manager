// Empty-grounding state and record helpers.
// Self-contained module: no internal dependencies.

const NEEDS_REGROUNDING = 'needs-regrounding';
const EMPTY_GROUNDING_PREFIX = 'empty-grounding:';
const STRATEGY_INITIAL = 'initial';
const STRATEGY_BROADENED = 'broadened';

function buildZeroHitRecord({ attemptCount, zeroHitQuery, strategy }) {
  return { attemptCount, zeroHitQuery, strategy };
}

function buildBlockedReason(message) {
  return `${EMPTY_GROUNDING_PREFIX}${message}`;
}

module.exports = {
  NEEDS_REGROUNDING,
  EMPTY_GROUNDING_PREFIX,
  STRATEGY_INITIAL,
  STRATEGY_BROADENED,
  buildZeroHitRecord,
  buildBlockedReason,
};
