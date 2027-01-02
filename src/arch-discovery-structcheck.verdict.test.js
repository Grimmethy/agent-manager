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
  const v = structureVerdict(report, { artifactPath: 'out/doc.md' });
  assert.equal(v.status, 'errors_found');
  assert.equal(v.total, 25);
  assert.deepEqual(v.byType, { 'missing-Benefits': 25 });
  assert.equal(v.locations.length, 20);
  assert.equal(v.truncated, true);
});

test('locations hold only at, id and type, with at = artifactPath:line, and no candidate text', () => {
  const report = IDS_25.map((id) => candidate(id, 'Solution')).join('\n');
  const v = structureVerdict(report, { artifactPath: 'out/doc.md' });
  for (const loc of v.locations) {
    assert.deepEqual(Object.keys(loc).sort(), ['at', 'id', 'type']);
    assert.match(loc.at, /^out\/doc\.md:\d+$/);
    assert.match(loc.id, /^AC-\d{3}$/);
    assert.equal(loc.type, 'missing-Solution');
    assert.doesNotMatch(JSON.stringify(loc), /Title|Problem: p|Benefits: b/);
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

test('no AC headings -> exactly one no-candidate-headings finding', () => {
  const v = structureVerdict('I cannot verify this draft against the provided inputs.');
  assert.equal(v.status, 'errors_found');
  assert.equal(v.total, 1);
  assert.deepEqual(v.byType, { 'no-candidate-headings': 1 });
});

test('empty and whitespace-only responses -> empty status', () => {
  assert.equal(structureVerdict('').status, 'empty');
  assert.equal(structureVerdict('   ').status, 'empty');
});

test('non-string input does not throw', () => {
  assert.equal(structureVerdict(undefined).status, 'empty');
});

test('errors_found exactly when checkStructure reports not ok, and checkStructure results are unchanged', () => {
  const fixtures = [
    [candidate('AC-001'), candidate('AC-002')].join('\n'),
    candidate('AC-001', 'Benefits'),
    'I cannot verify this draft.',
  ];
  for (const x of fixtures) {
    assert.equal(checkStructure(x).ok === false, structureVerdict(x).status === 'errors_found');
  }
  assert.deepEqual(checkStructure(''), { ok: true, reason: 'empty response -- valid outcome, means no real friction found' });
  assert.equal(checkStructure(fixtures[0]).ok, true);
  assert.equal(checkStructure(fixtures[1]).ok, false);
  assert.equal(checkStructure(fixtures[2]).ok, false);
});
