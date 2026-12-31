'use strict';

// Plan-pass degenerate detection and retry-strategy rotation.
//
// Plan-level checks only (empty, truncated, too-short). The per-call detector
// `detectDegenerate` in src/local-client.js handles repetition and gibberish on
// each model response; this module does not duplicate those rules.

const STRATEGIES = Object.freeze([
  'baseline',
  'reduced-output',
  'split-scope',
  'temperature-plus-reduced',
]);

// Assumed minimum plan length (characters). Verify against real plan outputs.
const MIN_PLAN_CHARS = 200;
// Assumed ratio of originalLimit (the output token/char budget) below which a plan is too short.
const MIN_PLAN_RATIO = 0.1;

const TERMINATORS = new Set(['.', '!', '?', ')', '"', "'", '`']);

function detectDegeneratePlan(plan, originalLimit) {
  const text = typeof plan === 'string' ? plan.trim() : '';
  if (text === '') return 'empty';

  const last = text[text.length - 1];
  if (!TERMINATORS.has(last)) return 'truncated';

  const limit = Number.isFinite(originalLimit) && originalLimit > 0 ? originalLimit : 0;
  const minChars = Math.max(MIN_PLAN_CHARS, Math.floor(limit * MIN_PLAN_RATIO));
  if (text.length < minChars) return 'too-short';

  return null;
}

function getNextRetryStrategy(attempt, strategiesTried) {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new TypeError('attempt must be a positive integer');
  }
  if (!Array.isArray(strategiesTried)) {
    throw new TypeError('strategiesTried must be an array');
  }
  for (const s of STRATEGIES) {
    if (!strategiesTried.includes(s)) return s;
  }
  return null;
}

function buildRetryPrompt(previousFailureType) {
  switch (previousFailureType) {
    case 'empty':
      return 'The previous plan was empty. Produce a complete plan with every required section filled in.';
    case 'truncated':
      return 'The previous plan was cut off mid-sentence. Write a shorter plan that finishes its last sentence before stopping.';
    case 'too-short':
      return 'The previous plan was too short. Produce the full plan with all steps and checks.';
    default:
      return 'The previous plan attempt did not complete. Produce a complete, well-formed plan.';
  }
}

module.exports = {
  STRATEGIES,
  MIN_PLAN_CHARS,
  MIN_PLAN_RATIO,
  detectDegeneratePlan,
  getNextRetryStrategy,
  buildRetryPrompt,
};
