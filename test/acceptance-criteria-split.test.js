'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeList } = require('../src/acceptance-criteria.js');

test('a 400-character three-sentence line comes back as three complete lines', () => {
  const s1 = 'The first checkable fact ' + 'a'.repeat(101) + ' holds.';
  const s2 = 'The second checkable fact ' + 'b'.repeat(100) + ' holds.';
  const s3 = 'The third checkable fact ' + 'c'.repeat(100) + ' holds.';
  const input = [s1, s2, s3].join(' ');
  assert.equal(input.length, 400);
  const out = normalizeList(input);
  assert.deepEqual(out, [s1, s2, s3]);
  for (const line of out) assert.match(line, /[.!?]$/);
});

test('a 400-character line with no break point comes back as one item equal to the input', () => {
  const input = 'b'.repeat(400);
  assert.deepEqual(normalizeList(input), [input]);
});

test('ten short lines come back as ten items', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `Short check number ${i + 1}.`);
  const out = normalizeList(lines);
  assert.equal(out.length, 10);
  assert.deepEqual(out, lines);
});

test('a short list comes back equal to the input after trim', () => {
  const input = ['One check.', '  Two check.  ', 'Three check.'];
  assert.deepEqual(normalizeList(input), ['One check.', 'Two check.', 'Three check.']);
});
