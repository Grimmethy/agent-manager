const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldBlockZeroCandidate } = require('./zero-candidate-policy.js');

test('guarded source kind with zeroCandidates true blocks', () => {
  assert.equal(shouldBlockZeroCandidate({ sourceKind: 'observability_fix', zeroCandidates: true }), true);
  assert.equal(shouldBlockZeroCandidate({ sourceKind: 'adhoc', zeroCandidates: true }), true);
});

test('discovery source kind with zeroCandidates true does not block', () => {
  assert.equal(shouldBlockZeroCandidate({ sourceKind: 'arch_discovery', zeroCandidates: true }), false);
  assert.equal(shouldBlockZeroCandidate({ sourceKind: 'observability_review', zeroCandidates: true }), false);
});

test('zeroCandidates false or absent does not block for any kind', () => {
  assert.equal(shouldBlockZeroCandidate({ sourceKind: 'observability_fix', zeroCandidates: false }), false);
  assert.equal(shouldBlockZeroCandidate({ sourceKind: 'adhoc' }), false);
  assert.equal(shouldBlockZeroCandidate({ sourceKind: 'arch_discovery' }), false);
});

test('prose saying nothing to apply without the structured flag is not blocked', () => {
  const input = { sourceKind: 'observability_fix', implementResponse: 'nothing to apply' };
  assert.equal(shouldBlockZeroCandidate({ sourceKind: input.sourceKind }), false);
});
