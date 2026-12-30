// Step 1 of 3: new module, no production caller yet, main unchanged.
'use strict';

// Every turn-budget stop requeues. There is no cap on the early-stop count.
// stopInfo is accepted for the shared contract but does not affect the decision.
function decideBudgetStop(priorEarlyStops, stopInfo) {
  const n = (Number(priorEarlyStops) || 0) + 1;
  return { action: 'requeue', earlyStops: n };
}

// Returns the carry-forward text for the next pass. Never returns an empty string.
function buildContinuationContext(remainingWork) {
  const text = typeof remainingWork === 'string' ? remainingWork.trim() : '';
  if (!text) {
    return 'Continuation from a previous pass that hit its turn budget. No remaining work was recorded.';
  }
  return 'Continuation from a previous pass that hit its turn budget. Remaining work: ' + text;
}

module.exports = { decideBudgetStop, buildContinuationContext };
