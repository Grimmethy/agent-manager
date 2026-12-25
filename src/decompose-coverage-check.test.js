'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { requiredNames, coverageGaps } = require('./decompose-coverage-check.js');

const REQUEST = [
  'Build the widget importer.',
  'Failure states:',
  '- disk full',
  '- network down',
  'Live check: run the importer against a sample feed',
].join('\n');

test('requiredNames returns failure states and the live-check line', () => {
  assert.deepEqual(requiredNames(REQUEST), ['disk full', 'network down', 'run the importer against a sample feed']);
});

test('requiredNames reads an inline semicolon-separated failure states line', () => {
  assert.deepEqual(requiredNames('FAILURE STATES: disk full; network down'), ['disk full', 'network down']);
});

test('requiredNames returns [] for empty or non-string input', () => {
  assert.deepEqual(requiredNames(''), []);
  assert.deepEqual(requiredNames(null), []);
  assert.deepEqual(requiredNames(42), []);
});

test('a split covering only one of two failure states reports the other missing', () => {
  const names = ['disk full', 'network down'];
  const r = coverageGaps(names, [{ rawText: 'Handle disk full by stopping.' }, { rawText: 'Unrelated piece.' }]);
  assert.deepEqual(r, { missing: ['network down'], duplicated: [] });
});

test('a split covering every name has no gaps', () => {
  const names = requiredNames(REQUEST);
  const pieces = [
    { rawText: 'Handle disk full and network down.' },
    { rawText: 'Then run the importer against a sample feed.' },
  ];
  assert.deepEqual(coverageGaps(names, pieces), { missing: [], duplicated: [] });
});

test('a name appearing in two pieces is reported duplicated', () => {
  const r = coverageGaps(['disk full'], [{ rawText: 'cover disk full' }, { rawText: 'also disk full here' }]);
  assert.deepEqual(r, { missing: [], duplicated: ['disk full'] });
});

test('a live-check line in no piece is reported missing', () => {
  const names = requiredNames(REQUEST);
  const r = coverageGaps(names, [{ rawText: 'disk full and network down' }]);
  assert.deepEqual(r, { missing: ['run the importer against a sample feed'], duplicated: [] });
});

test('matching ignores case and whitespace differences', () => {
  const r = coverageGaps(['disk full'], [{ rawText: 'handle  DISK\n FULL now' }]);
  assert.deepEqual(r, { missing: [], duplicated: [] });
});

test('bad pieces input never throws', () => {
  assert.deepEqual(coverageGaps(['x'], null), { missing: ['x'], duplicated: [] });
  assert.deepEqual(coverageGaps(['x'], [null, { rawText: 5 }]), { missing: ['x'], duplicated: [] });
});
