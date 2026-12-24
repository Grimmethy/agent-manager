'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveAcceptanceCriteria } = require('./acceptance-criteria.js');

const PLAN = 'plan text\n\nCRITERIA:\n- `realFn` returns 1\n- `madeUpThing` exists';

test('a name the repo has but the request does not mention stays unmarked', () => {
  const task = { promptContext: { rawText: 'fix other' }, planResponse: 'CRITERIA:\n- `realFn` returns 1' };
  const r = resolveAcceptanceCriteria(task, { isInRepo: (t) => t === 'realFn' });
  assert.deepEqual(r.criteria, ['`realFn` returns 1']);
  assert.equal(r.invented, undefined);
});

test('an invented name is tagged with backticks removed, and its original text is listed in invented', () => {
  const task = { promptContext: { rawText: 'fix realFn' }, planResponse: PLAN };
  const r = resolveAcceptanceCriteria(task, { isInRepo: () => false });
  assert.equal(r.criteria.length, 2);
  assert.equal(r.criteria[0], '`realFn` returns 1');
  assert.ok(r.criteria[1].includes('invented identifier'));
  assert.ok(!r.criteria[1].includes('`madeUpThing`'));
  assert.ok(r.criteria[1].includes('madeUpThing exists'));
  assert.deepEqual(r.invented, ['`madeUpThing` exists']);
});

test('a criterion whose only content is an invented name is dropped and listed in invented', () => {
  const task = { planResponse: 'CRITERIA:\n- `madeUpThing`' };
  const r = resolveAcceptanceCriteria(task, { requestText: undefined, isInRepo: () => false, repoRoot: undefined });
  assert.deepEqual(r.criteria, []);
  assert.deepEqual(r.invented, ['`madeUpThing`']);
});

test('no repoRoot and no lookup: criteria are exactly as without the guard', () => {
  const task = { promptContext: { rawText: 'fix realFn' }, planResponse: PLAN };
  const r = resolveAcceptanceCriteria(task);
  assert.deepEqual(r, { criteria: ['`realFn` returns 1', '`madeUpThing` exists'], source: 'plan-derived' });
});

test('a throwing lookup leaves criteria unchanged and reports the skip', () => {
  const task = { promptContext: { rawText: 'fix realFn' }, planResponse: PLAN };
  const r = resolveAcceptanceCriteria(task, { isInRepo: () => { throw new Error('git failed'); } });
  assert.deepEqual(r.criteria, ['`realFn` returns 1', '`madeUpThing` exists']);
  assert.equal(r.invented, undefined);
  assert.match(r.inventedSkipped, /git failed/);
});

test('promptContext criteria are never tagged or dropped, even with an unknown name', () => {
  const task = { promptContext: { rawText: 'fix realFn', acceptanceCriteria: ['`madeUpThing` exists'] } };
  const r = resolveAcceptanceCriteria(task, { isInRepo: () => false });
  assert.deepEqual(r, { criteria: ['`madeUpThing` exists'], source: 'promptContext' });
});
