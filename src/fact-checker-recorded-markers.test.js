'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { extractRecordedPrintMarkers } = require('./fact-checker.js');

// A label written literally before `=$(` in an echo or printf is recorded.
test('echo LABEL=$(...) records the label written before the substitution', () => {
  assert.ok(extractRecordedPrintMarkers('echo DIFF_LINES=$(wc -l x)').has('DIFF_LINES'));
});

// A capital label printed as a whole literal string by console.log in a node -e command is recorded.
test("node -e console.log('LABEL') records the label", () => {
  assert.ok(extractRecordedPrintMarkers("node -e \"console.log('LOAD_OK')\"").has('LOAD_OK'));
});

// A name that only appears in a search command is not recorded.
test('grep LABEL file records nothing', () => {
  assert.deepEqual([...extractRecordedPrintMarkers('grep LOAD_OK file')], []);
});

// A name that only appears inside a substitution is not recorded.
test('echo $(cat NAME) records nothing', () => {
  assert.deepEqual([...extractRecordedPrintMarkers('echo $(cat SECRET_NAME)')], []);
});

// A concatenated console.log argument is not a whole literal label.
test("node -e console.log('LABEL' + x) records nothing", () => {
  assert.deepEqual([...extractRecordedPrintMarkers("node -e \"console.log('LOAD_OK' + x)\"")], []);
});
