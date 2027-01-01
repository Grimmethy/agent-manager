'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createIntentFiles } = require('./decompose-premise-check.js');

test('a create verb introduces the path it precedes', () => {
  assert.deepStrictEqual(createIntentFiles('Create src/carry-piece.js with the pure helper.'), ['src/carry-piece.js']);
});

test('a path only read or referenced is not returned', () => {
  assert.deepStrictEqual(createIntentFiles('Read src/a.js for the helper shape.'), []);
});

test('a create verb does not introduce a path past another path token', () => {
  assert.deepStrictEqual(createIntentFiles('Create src/a.js and update src/b.js.'), ['src/a.js']);
});

test('empty or missing text returns an empty list', () => {
  assert.deepStrictEqual(createIntentFiles(''), []);
  assert.deepStrictEqual(createIntentFiles(undefined), []);
});
