'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkStructure, structureVerdict } = require('./arch-discovery-structcheck.js');

function candidate(id, omit) {
  const sections = [['Problem', 'p'], ['Solution', 's'], ['Benefits', 'b']].filter(([n]) => n !== omit);
  return [`### ${id} Title`, ...sections.map(([n, v]) => `${n}: ${v}`), ''].join('\n');
}

const IDS_25 = Array.from({ length: 25 }, (_, i) => `AC-${String(i + 1).padStart(3, '0')}`);

test('25 candidates each missing Benefits -> errors_found, capped at 20 locations', () => {
  const report = IDS_25.map((id) => candidate(id, 'Benefits')).join('\n');
  const v = structureVerdict(report);
  assert.equal(v.status, 'errors_found');
  assert.equal(v.total, 25);
  assert.deepEqual(v.byType, { 'missing-Benefits': 25 });
  assert.equal(Object.values(v.byType).reduce((a, b) => a + b, 0), 25);
  assert.equal(v.locations.length, 20);
  assert.equal(v.truncated, true);
});

test('locations hold only line, id and type -- never candidate text', () => {
  const report = IDS_25.map((id) => candidate(id, 'Solution')).join('\n');
  const v = structureVerdict(report);
  for (const loc of v.locations) {
    assert.deepEqual(Object.keys(loc).sort(), ['id', 'line', 'type']);
    assert.equal(typeof loc.line, 'number');
    assert.match(loc.id, /^AC-\d{3}$/);
    assert.equal(loc.type, 'missing-Solution');
  }
});

test('complete candidates -> success with no locations', () => {
  const report = [candidate('AC-001'), candidate('AC-002')].join('\n');
  const v = structureVerdict(report);
  assert.equal(v.status, 'success');
  assert.equal(v.total, 0);
  assert.deepEqual(v.locations, []);
  assert.equal(v.truncated, false);
});

test('no AC headings -> no-candidate-headings finding', () => {
  const v = structureVerdict('I cannot verify this draft against the provided inputs.');
  assert.equal(v.status, 'errors_found');
  assert.deepEqual(v.byType, { 'no-candidate-headings': 1 });
  assert.deepEqual(v.locations, [{ line: 1, id: null, type: 'no-candidate-headings' }]);
});

test('empty response -> empty status', () => {
  assert.equal(structureVerdict('').status, 'empty');
  assert.equal(structureVerdict('   ').status, 'empty');
});

test('checkStructure keeps its ok flag for the same fixtures', () => {
  assert.equal(checkStructure('').ok, true);
  assert.equal(checkStructure([candidate('AC-001'), candidate('AC-002')].join('\n')).ok, true);
  assert.equal(checkStructure(candidate('AC-001', 'Benefits')).ok, false);
  assert.equal(checkStructure('I cannot verify this draft.').ok, false);
});
