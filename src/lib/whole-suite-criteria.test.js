'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WHOLE_SUITE_RULE, COVERING_TESTS_CRITERION, replaceWholeSuiteCriteria } = require('./whole-suite-criteria.js');
const { buildPlanPrompt } = require('../prompts.js');

const WHOLE = 'The full existing test suite passes after the change.';
const NAMED = 'node --test src/x.test.js passes';

test('whole-suite criterion is replaced when the task does not ask for the whole suite', () => {
  const r = replaceWholeSuiteCriteria([WHOLE], false);
  assert.deepEqual(r.criteria, [COVERING_TESTS_CRITERION]);
  assert.deepEqual(r.replaced, [{ old: WHOLE, new: COVERING_TESTS_CRITERION }]);
});

test('whole-suite criterion is kept when the task asks for the whole suite', () => {
  const r = replaceWholeSuiteCriteria([WHOLE], true);
  assert.deepEqual(r.criteria, [WHOLE]);
  assert.deepEqual(r.replaced, []);
});

test('a criterion naming a test file is untouched in both cases', () => {
  for (const flag of [true, false]) {
    const r = replaceWholeSuiteCriteria([NAMED], flag);
    assert.deepEqual(r.criteria, [NAMED]);
    assert.deepEqual(r.replaced, []);
  }
});

test('non-boolean asksWholeSuite or non-array criteria returns the input unchanged', () => {
  const input = [WHOLE];
  const a = replaceWholeSuiteCriteria(input, 'yes');
  assert.equal(a.criteria, input);
  assert.deepEqual(a.replaced, []);
  const notArray = 'The full existing test suite passes';
  const b = replaceWholeSuiteCriteria(notArray, false);
  assert.equal(b.criteria, notArray);
  assert.deepEqual(b.replaced, []);
});

test('WHOLE_SUITE_RULE is a non-empty string', () => {
  assert.equal(typeof WHOLE_SUITE_RULE, 'string');
  assert.ok(WHOLE_SUITE_RULE.length > 0);
});

test('the plan prompt contains WHOLE_SUITE_RULE', () => {
  const prompt = buildPlanPrompt({
    id: 'whole-suite-prompt-check',
    source: 'adhoc',
    domain: 'adhoc',
    title: 'Whole-suite prompt check',
    promptContext: { rawText: 'Check the plan prompt.' },
  });
  assert.ok(prompt.includes(WHOLE_SUITE_RULE));
});

test('a mixed list replaces only the whole-suite entries, in order, and reports each one', () => {
  const r = replaceWholeSuiteCriteria([WHOLE, NAMED, WHOLE], false);
  assert.deepEqual(r.criteria, [COVERING_TESTS_CRITERION, NAMED, COVERING_TESTS_CRITERION]);
  assert.deepEqual(r.replaced, [
    { old: WHOLE, new: COVERING_TESTS_CRITERION },
    { old: WHOLE, new: COVERING_TESTS_CRITERION },
  ]);
});

test('the input array is not mutated when whole-suite criteria are replaced', () => {
  const input = [WHOLE, NAMED];
  const copy = [...input];
  replaceWholeSuiteCriteria(input, false);
  assert.deepEqual(input, copy);
});

test('with the flag true, a mixed list is returned unchanged and nothing is reported', () => {
  const input = [WHOLE, NAMED];
  const r = replaceWholeSuiteCriteria(input, true);
  assert.deepEqual(r.criteria, [WHOLE, NAMED]);
  assert.deepEqual(r.replaced, []);
});
