'use strict';

function isValidWeight(w) {
  return typeof w === 'number' && Number.isFinite(w) && w >= 0;
}

/**
 * Weighted pass fraction over a list of criteria.
 *
 * @param {Array<{passed: boolean, weight?: number}>} criteria
 * @param {{defaultWeight: number}} options  weight used when a criterion has no weight
 * @returns {{fraction: number, defaulted: number[]}
 *   | {verdict: 'no_verdict', reason: 'empty'|'zero_weight'}}
 * @throws {TypeError} on a non-numeric or negative weight, a non-boolean
 *   `passed`, or an invalid defaultWeight
 */
function weightedPass(criteria, options) {
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return { verdict: 'no_verdict', reason: 'empty' };
  }

  const defaultWeight = options == null ? undefined : options.defaultWeight;
  if (!isValidWeight(defaultWeight)) {
    throw new TypeError('defaultWeight must be a finite non-negative number');
  }

  // Validate every criterion before any summing.
  const resolved = [];
  const defaulted = [];
  criteria.forEach((c, i) => {
    if (c === null || typeof c !== 'object') {
      throw new TypeError(`criterion ${i} must be an object`);
    }
    if (typeof c.passed !== 'boolean') {
      throw new TypeError(`criterion ${i}: passed must be a boolean`);
    }
    let w;
    if (c.weight === undefined) {
      w = defaultWeight;
      defaulted.push(i);
    } else if (isValidWeight(c.weight)) {
      w = c.weight;
    } else {
      throw new TypeError(`criterion ${i}: weight must be a finite non-negative number`);
    }
    resolved.push({ passed: c.passed, weight: w });
  });

  let total = 0;
  let passedTotal = 0;
  for (const { passed, weight } of resolved) {
    total += weight;
    if (passed) passedTotal += weight;
  }

  if (total === 0) {
    return { verdict: 'no_verdict', reason: 'zero_weight' };
  }

  return { fraction: passedTotal / total, defaulted };
}

module.exports = { weightedPass };
