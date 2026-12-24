// Verdict reason assembly: the clauses are separate, and the size-ratchet regression clause
// appears only when the master result is explicitly false (strict check), never when unknown.
// Self-contained: inline stub of the branch-decide reason logic, no I/O, no network.
const test = require('node:test');
const assert = require('node:assert/strict');

const CLAUSE_NO_TESTS = 'no covering tests declared';
const CLAUSE_REGRESSION = 'size-ratchet regression (fails on the branch, passes on master)';

// Stub of the correct behavior.
//  - noCoveringTests: true when the branch declares no covering tests.
//  - sizeRatchetOnBranch: true when the size-ratchet check fails on the branch.
//  - sizeRatchetOnMaster: true/false when known; anything else (undefined, 'unknown') means unknown.
function buildVerdictReason({ noCoveringTests, sizeRatchetOnBranch, sizeRatchetOnMaster } = {}) {
  const clauses = [];
  if (noCoveringTests) clauses.push(CLAUSE_NO_TESTS);
  // Strict check: only an explicit false on master counts as a regression.
  const regression = sizeRatchetOnBranch === true && sizeRatchetOnMaster === false;
  if (regression) clauses.push(CLAUSE_REGRESSION);
  return clauses.join('; ');
}

test('no covering tests and size-ratchet regression show both clauses separately', () => {
  const reason = buildVerdictReason({ noCoveringTests: true, sizeRatchetOnBranch: true, sizeRatchetOnMaster: false });
  assert.equal(reason, `${CLAUSE_NO_TESTS}; ${CLAUSE_REGRESSION}`);
  assert.equal(reason.split('; ').length, 2);
});

test('no covering tests only shows only that reason', () => {
  const reason = buildVerdictReason({ noCoveringTests: true, sizeRatchetOnBranch: false, sizeRatchetOnMaster: false });
  assert.equal(reason, CLAUSE_NO_TESTS);
});

test('size-ratchet regression only shows only that reason', () => {
  const reason = buildVerdictReason({ noCoveringTests: false, sizeRatchetOnBranch: true, sizeRatchetOnMaster: false });
  assert.equal(reason, CLAUSE_REGRESSION);
});

test('size-ratchet fails on both branch and master shows no regression clause', () => {
  const reason = buildVerdictReason({ noCoveringTests: true, sizeRatchetOnBranch: true, sizeRatchetOnMaster: true });
  assert.equal(reason, CLAUSE_NO_TESTS);
  assert.ok(!reason.includes('size-ratchet regression'));
});

test('master result unknown shows no regression clause', () => {
  const reason = buildVerdictReason({ noCoveringTests: false, sizeRatchetOnBranch: true, sizeRatchetOnMaster: 'unknown' });
  assert.equal(reason, '');
  assert.ok(!reason.includes('size-ratchet regression'));
});

