'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPostOpRecord, GETTERS } = require('./record-builder.js');
const { ROLES } = require('./roles.js');

// Fixture sources: every getter returns known values, so each record field can be asserted exactly.
function fixtureSources() {
  return {
    triesPerPiece: () => ({ 'piece-a': 3, 'piece-b': 1 }),
    firstTryPasses: () => 1,
    stalls: () => [{ durationMs: 120000, actor: 'dev-manager' }, { durationMs: 45000, actor: 'ceo' }],
    tokensByModel: () => ({ 'model-x': 4200, 'model-y': 900 }),
    earlierFixes: () => [{ id: 'fix-1', count: 2 }],
  };
}

function without(sources, name) {
  const copy = { ...sources };
  delete copy[name];
  return copy;
}

test('ROLES is the two post-op roles, in order', () => {
  assert.deepStrictEqual(ROLES, ['dev-manager', 'ceo']);
});

test('GETTERS names the five data sources', () => {
  assert.deepStrictEqual(GETTERS, ['triesPerPiece', 'firstTryPasses', 'stalls', 'tokensByModel', 'earlierFixes']);
});

test('the record holds every field from the fixture data (acceptance line 4)', () => {
  const record = buildPostOpRecord('feat-1', fixtureSources());
  assert.equal(record.featureId, 'feat-1');
  assert.deepStrictEqual(record.triesPerPiece, { 'piece-a': 3, 'piece-b': 1 });
  assert.equal(record.firstTryPasses, 1);
  assert.deepStrictEqual(record.stalls, [{ durationMs: 120000, actor: 'dev-manager' }, { durationMs: 45000, actor: 'ceo' }]);
  assert.deepStrictEqual(record.tokensByModel, { 'model-x': 4200, 'model-y': 900 });
  assert.deepStrictEqual(record.earlierFixes, [{ id: 'fix-1', count: 2 }]);
});

for (const name of GETTERS) {
  test(`throws naming the getter when ${name} is removed`, () => {
    assert.throws(() => buildPostOpRecord('feat-1', without(fixtureSources(), name)), new RegExp(name));
  });
}

const MISSING_CASES = [['undefined', undefined], ['null', null]];
for (const name of GETTERS) {
  for (const [label, value] of MISSING_CASES) {
    test(`throws naming ${name} when it returns ${label}`, () => {
      const sources = fixtureSources();
      sources[name] = () => value;
      assert.throws(() => buildPostOpRecord('feat-1', sources), new RegExp(name));
    });
  }
}

const NON_FUNCTION_CASES = [['a number', 42], ['a string', 'not a function']];
for (const name of GETTERS) {
  for (const [label, value] of NON_FUNCTION_CASES) {
    test(`throws naming ${name} when it is ${label}, not a function`, () => {
      const sources = fixtureSources();
      sources[name] = value;
      assert.throws(() => buildPostOpRecord('feat-1', sources), new RegExp(name));
    });
  }
}

test('empty stalls and empty earlier fixes give a record (acceptance line 5)', () => {
  const sources = fixtureSources();
  sources.stalls = () => [];
  sources.earlierFixes = () => [];
  const record = buildPostOpRecord('feat-1', sources);
  assert.deepStrictEqual(record.stalls, []);
  assert.deepStrictEqual(record.earlierFixes, []);
  assert.equal(record.featureId, 'feat-1');
});

test('an empty object from a getter is data, not missing', () => {
  const sources = fixtureSources();
  sources.tokensByModel = () => ({});
  assert.deepStrictEqual(buildPostOpRecord('feat-1', sources).tokensByModel, {});
});

test('a numeric zero is data, not an empty result', () => {
  const sources = fixtureSources();
  sources.firstTryPasses = () => 0;
  assert.equal(buildPostOpRecord('feat-1', sources).firstTryPasses, 0);
});
