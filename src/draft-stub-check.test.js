'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { findStubMarkers, findAcceptanceFailures, STUB_MARKERS } = require('./draft-stub-check.js');

test('STUB_MARKERS lists exactly the four markers', () => {
  assert.deepStrictEqual([...STUB_MARKERS], ['placeholder', 'for now', 'in a real implementation', 'TODO']);
});

test('every marker in STUB_MARKERS is flagged (removing one fails here)', () => {
  for (const m of STUB_MARKERS) {
    const text = `const x = 1; // ${m} here`;
    const hits = findStubMarkers([{ line: 7, text }]);
    assert.strictEqual(hits.length, 1, m);
    assert.deepStrictEqual(hits[0], { lineNo: 7, line: text, marker: m });
  }
});

test('each named marker is detected, case-insensitively', () => {
  assert.strictEqual(findStubMarkers([{ line: 1, text: 'return PlaceHolder;' }])[0].marker, 'placeholder');
  assert.strictEqual(findStubMarkers([{ line: 1, text: 'ok For Now' }])[0].marker, 'for now');
  assert.strictEqual(findStubMarkers([{ line: 1, text: '// In a real implementation this calls the API' }])[0].marker, 'in a real implementation');
  assert.strictEqual(findStubMarkers([{ line: 1, text: '// todo: later' }])[0].marker, 'TODO');
});

test('plain strings use 1-based index; clean line and bad input yield nothing', () => {
  assert.deepStrictEqual(findStubMarkers(['const a = 1;', 'x // TODO']).map((h) => h.lineNo), [2]);
  assert.deepStrictEqual(findStubMarkers([{ line: 3, text: 'const a = 1;' }]), []);
  assert.deepStrictEqual(findStubMarkers(null), []);
});

test('a FAIL line in the Acceptance block is reported', () => {
  const draft = 'Done.\n\nAcceptance:\n1. a -- ran x -- PASS ok\n2. b -- ran y -- FAIL boom\n';
  const hits = findAcceptanceFailures(draft);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].lineNo, 5);
  assert.strictEqual(hits[0].marker, 'FAIL');
  assert.deepStrictEqual(findAcceptanceFailures('Acceptance:\n1. a -- x -- PASS\n'), []);
});

test('a missing Acceptance block yields a missing-block hit', () => {
  const hits = findAcceptanceFailures('just a summary, FAIL elsewhere');
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].marker, 'missing-acceptance-block');
});
