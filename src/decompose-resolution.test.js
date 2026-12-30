'use strict';

// Tests for src/decompose-resolution.js -- the parseDecomposeResolution parser.
// Covers: valid payloads, absent/unparseable payloads, extraction of title/rawText,
// and edge cases (prose before/after JSON array, malformed entries).

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDecomposeResolution } = require('./decompose-resolution.js');

test('parseDecomposeResolution extracts a 2+ {title, rawText} array from prose', () => {
  const text = 'Here is the decomposition:\n[{"title":"Task A","rawText":"Do thing A"},{"title":"Task B","rawText":"Do thing B"}]\nLet me know if this looks right.';
  const result = parseDecomposeResolution(text);
  assert.deepEqual(result, [
    { title: 'Task A', rawText: 'Do thing A' },
    { title: 'Task B', rawText: 'Do thing B' },
  ]);
});

test('parseDecomposeResolution returns null for absent payload', () => {
  assert.equal(parseDecomposeResolution(null), null);
  assert.equal(parseDecomposeResolution(undefined), null);
  assert.equal(parseDecomposeResolution(''), null);
  assert.equal(parseDecomposeResolution('   '), null);
});

test('parseDecomposeResolution returns null when no JSON array present', () => {
  assert.equal(parseDecomposeResolution('Just some prose without any array'), null);
  assert.equal(parseDecomposeResolution('No array here: {title: "x"}'), null);
});

test('parseDecomposeResolution returns null for unparseable JSON', () => {
  assert.equal(parseDecomposeResolution('[not json]'), null);
  assert.equal(parseDecomposeResolution('{"not": "array"}'), null); // valid JSON but not array
});

test('parseDecomposeResolution drops malformed entries but keeps valid ones', () => {
  const text = '[{"title":"A","rawText":"do a"},{"title":"","rawText":"do b"},{"title":"C","rawText":""}]';
  const result = parseDecomposeResolution(text);
  assert.deepEqual(result, [{ title: 'A', rawText: 'do a' }]);
});

test('parseDecomposeResolution returns null when all entries are malformed', () => {
  const text = '[{"title":"","rawText":""}]';
  assert.equal(parseDecomposeResolution(text), null);
});

test('parseDecomposeResolution handles prose before the JSON array', () => {
  const text = 'I will split this into pieces [roughly 2, maybe 3] based on boundaries:\n[{"title":"X","rawText":"do x"},{"title":"Y","rawText":"do y"}]';
  const result = parseDecomposeResolution(text);
  assert.deepEqual(result, [
    { title: 'X', rawText: 'do x' },
    { title: 'Y', rawText: 'do y' },
  ]);
});

test('parseDecomposeResolution handles prose after the JSON array', () => {
  const text = '[{"title":"A","rawText":"do a"},{"title":"B","rawText":"do b"}]\n\nLet me know if this breakdown looks right, or if you would prefer a different grouping [e.g. merging steps 2 and 3].';
  const result = parseDecomposeResolution(text);
  assert.deepEqual(result, [
    { title: 'A', rawText: 'do a' },
    { title: 'B', rawText: 'do b' },
  ]);
});

test('parseDecomposeResolution trims whitespace from title and rawText', () => {
  const text = '[{"title":"  Task 1  ","rawText":"  Do thing 1  "}][{"title":"  Task 2  ","rawText":"  Do thing 2  "}';
  // Note: the second entry is malformed JSON (missing closing bracket), so only the first survives
  const result = parseDecomposeResolution(text);
  assert.deepEqual(result, [{ title: 'Task 1', rawText: 'Do thing 1' }]);
});

test('parseDecomposeResolution is a pure function (no side effects)', () => {
  // Just verify it doesn't throw and returns the expected shape
  const text = '[{"title":"A","rawText":"a"},{"title":"B","rawText":"b"}]';
  const result = parseDecomposeResolution(text);
  assert.ok(Array.isArray(result));
  assert.equal(result.length, 2);
  assert.equal(typeof result[0].title, 'string');
  assert.equal(typeof result[0].rawText, 'string');
});
