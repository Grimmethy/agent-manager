'use strict';

// Pure verdict for a partial check run. Inputs come from the caller; no step names or paths are hard-coded.
// Returns 'fail' | 'not-checked' | 'pass' and nothing else.

function assertArray(name, value) {
  if (!Array.isArray(value)) {
    throw new TypeError(`partialCheckStatus: ${name} must be an array`);
  }
}

function partialCheckStatus({ ranSteps, requiredSteps, failures = [] } = {}) {
  assertArray('ranSteps', ranSteps);
  assertArray('requiredSteps', requiredSteps);
  assertArray('failures', failures);

  const failed = new Set(failures);
  if (ranSteps.some((step) => failed.has(step))) return 'fail';

  const ran = new Set(ranSteps);
  if (requiredSteps.some((step) => !ran.has(step))) return 'not-checked';

  return 'pass';
}

module.exports = { partialCheckStatus };
