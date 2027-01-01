'use strict';

// touched-test-outcome.js -- classifies the touched-test check for a branch.
// Pure and synchronous: no file reads, no commands, no timers, no retries, no caps.
// Inputs: cargoRan (boolean), branchFailures and mainFailures (arrays of failure records).
// A failure record is a string or a { file, name } object. A failure matches on the same key.
// A missing or non-array list is treated as empty.
// Returns { status, reason }, where status is 'pass', 'regression' or 'not-checked'.

function failureKey(f) {
  if (typeof f === 'string') return f;
  if (f && typeof f === 'object') return `${f.file}::${f.name}`;
  return String(f);
}

function keysOf(list) {
  return Array.isArray(list) ? list.map(failureKey) : [];
}

function classifyTouchedTests(input) {
  const o = input || {};
  if (!o.cargoRan) {
    return {
      status: 'not-checked',
      reason: 'touched-test check did not run; this is not a regression',
    };
  }
  const mainKeys = new Set(keysOf(o.mainFailures));
  const branchOnly = keysOf(o.branchFailures).filter((k) => !mainKeys.has(k));
  const n = branchOnly.length;
  if (n > 0) {
    return {
      status: 'regression',
      reason: `${n} touched test(s) fail on the branch and not on origin/main`,
    };
  }
  return {
    status: 'pass',
    reason: 'no touched test fails on the branch that does not also fail on origin/main',
  };
}

module.exports = { classifyTouchedTests };
