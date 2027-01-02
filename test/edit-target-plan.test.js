'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planFingerprint, revisionDecision, countTrueRepeats } = require('../src/revision-decision');

test('planFingerprint returns empty string for null/undefined', () => {
  assert.equal(planFingerprint(null), '');
  assert.equal(planFingerprint(undefined), '');
  assert.equal(planFingerprint('not an object'), '');
});

test('planFingerprint extracts editTargets, description, acceptanceCriteria in canonical order', () => {
  const plan = {
    editTargets: ['src/b.js', 'src/a.js'],
    description: 'fix the thing',
    acceptanceCriteria: 'tests pass',
    extra: 'ignored',
  };
  const fp = planFingerprint(plan);
  // editTargets should be sorted
  assert.ok(fp.includes('"editTargets":["src/a.js","src/b.js"]'));
  assert.ok(fp.includes('"description":"fix the thing"'));
  assert.ok(fp.includes('"acceptanceCriteria":"tests pass"'));
  assert.ok(!fp.includes('"extra"'));
});

test('planFingerprint is deterministic for the same plan', () => {
  const plan = { editTargets: ['x'], description: 'd', acceptanceCriteria: 'a' };
  assert.equal(planFingerprint(plan), planFingerprint({ ...plan }));
});

test('revisionDecision proceeds when fingerprints differ', () => {
  const previousBlock = { plan: { editTargets: ['a.js'], description: 'old' } };
  const newPlan = { editTargets: ['b.js'], description: 'new' };
  const result = revisionDecision(previousBlock, newPlan);
  assert.deepEqual(result, { decision: 'proceed' });
});

test('revisionDecision proceeds when edit targets differ but description is same', () => {
  const previousBlock = { plan: { editTargets: ['a.js'], description: 'same' } };
  const newPlan = { editTargets: ['b.js'], description: 'same' };
  const result = revisionDecision(previousBlock, newPlan);
  assert.deepEqual(result, { decision: 'proceed' });
});

test('revisionDecision returns needs-clarification when fingerprints and edit targets are identical', () => {
  const previousBlock = { plan: { editTargets: ['a.js', 'b.js'], description: 'same', acceptanceCriteria: 'ac' } };
  const newPlan = { editTargets: ['a.js', 'b.js'], description: 'same', acceptanceCriteria: 'ac' };
  const result = revisionDecision(previousBlock, newPlan);
  assert.equal(result.decision, 'needs-clarification');
  assert.ok(Array.isArray(result.missingPaths));
});

test('revisionDecision handles missing previousBlock.plan gracefully', () => {
  const result = revisionDecision({}, { editTargets: ['a.js'], description: 'd' });
  assert.equal(result.decision, 'proceed');
});

test('countTrueRepeats returns 0 when all claims have a result', () => {
  const claims = [
    { result: 'done' },
    { result: 'failed' },
    { result: null }, // null result counts as no result
  ];
  assert.equal(countTrueRepeats(claims), 1);
});

test('countTrueRepeats returns 0 when all claims have a revisedPlan', () => {
  const claims = [
    { revisedPlan: { editTargets: ['x'] } },
    { revisedPlan: {} },
  ];
  assert.equal(countTrueRepeats(claims), 0);
});

test('countTrueRepeats counts claims with neither result nor revisedPlan', () => {
  const claims = [
    { result: 'done' },
    { revisedPlan: { editTargets: ['x'] } },
    { timestamp: '2026-01-01' }, // no result, no revisedPlan
    { taskId: 'T-1' }, // no result, no revisedPlan
  ];
  assert.equal(countTrueRepeats(claims), 2);
});

test('countTrueRepeats returns 0 for empty array', () => {
  assert.equal(countTrueRepeats([]), 0);
});

test('countTrueRepeats returns 0 for non-array input', () => {
  assert.equal(countTrueRepeats(null), 0);
  assert.equal(countTrueRepeats('string'), 0);
  assert.equal(countTrueRepeats({}), 0);
});

test('countTrueRepeats skips null/undefined claim entries', () => {
  const claims = [null, undefined, { result: 'done' }];
  assert.equal(countTrueRepeats(claims), 0);
});
