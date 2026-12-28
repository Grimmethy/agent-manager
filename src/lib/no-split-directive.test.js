const { test } = require('node:test');
const assert = require('node:assert/strict');
const { detectNoSplitDirective } = require('./no-split-directive');

test('phrase on its own line is forbidden with its line number', () => {
  assert.deepEqual(detectNoSplitDirective('Goal\nDo NOT split this.'), { forbidden: true, line: 2 });
});

test('phrase on line 3 of a multi-line string reports line 3', () => {
  assert.deepEqual(detectNoSplitDirective('one\ntwo\nDo NOT split here'), { forbidden: true, line: 3 });
});

test('phrase only inside backticks is not a directive', () => {
  assert.deepEqual(detectNoSplitDirective('Use the `Do NOT split` marker'), { forbidden: false, line: null });
});

test('phrase only inside straight double quotes is not a directive', () => {
  assert.deepEqual(detectNoSplitDirective('He wrote "Do NOT split" in the notes'), { forbidden: false, line: null });
});

test('phrase only inside curly double quotes is not a directive', () => {
  assert.deepEqual(detectNoSplitDirective('He wrote \u201cDo NOT split\u201d in the notes'), { forbidden: false, line: null });
});

test('a later unquoted line still counts after a quoted line', () => {
  assert.deepEqual(detectNoSplitDirective('He wrote "Do NOT split"\nDo NOT split'), { forbidden: true, line: 2 });
});

test('the all-capitals form at the top of a one-piece task is a directive', () => {
  assert.deepEqual(detectNoSplitDirective('ONE PIECE, DO NOT SPLIT. Hand in the code, not a plan.\nFiles: src/a.js'), { forbidden: true, line: 1 });
  assert.deepEqual(detectNoSplitDirective('DO NOT SPLIT-OFF the parts'), { forbidden: false, line: null });
});

test('lowercase do not split is not a directive', () => {
  assert.deepEqual(detectNoSplitDirective('do not split this'), { forbidden: false, line: null });
});

test('Do NOT splitting is not a directive (word boundary)', () => {
  assert.deepEqual(detectNoSplitDirective('Do NOT splitting now'), { forbidden: false, line: null });
});

test('Do NOT split-off is not a directive (word boundary)', () => {
  assert.deepEqual(detectNoSplitDirective('Do NOT split-off the parts'), { forbidden: false, line: null });
});

test('unmatched quote on the line is ambiguous and resolves to not forbidden', () => {
  assert.deepEqual(detectNoSplitDirective('Do NOT split "this'), { forbidden: false, line: null });
});

test('non-string or empty input is not forbidden', () => {
  assert.deepEqual(detectNoSplitDirective(null), { forbidden: false, line: null });
  assert.deepEqual(detectNoSplitDirective(undefined), { forbidden: false, line: null });
  assert.deepEqual(detectNoSplitDirective(42), { forbidden: false, line: null });
  assert.deepEqual(detectNoSplitDirective(''), { forbidden: false, line: null });
});
