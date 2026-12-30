'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractTaskPoints } = require('../src/extract-task-points.js');

test('extractTaskPoints: extracts 6 WANTED points and 1 ACCEPTANCE line from FF-18 fixture', () => {
  const fixturePath = path.join(__dirname, 'fixtures', 'ff18-task-text.txt');
  const taskText = fs.readFileSync(fixturePath, 'utf-8');
  const result = extractTaskPoints(taskText);
  
  assert.equal(result.wanted.length, 6, 'should extract 6 WANTED points');
  assert.equal(result.acceptance.length, 1, 'should extract 1 ACCEPTANCE line');
  
  assert.equal(result.wanted[0].index, 1);
  assert.match(result.wanted[0].text, /registration endpoint/);
  assert.equal(result.wanted[5].index, 6);
  assert.match(result.wanted[5].text, /password reset/);
  
  assert.match(result.acceptance[0].text, /register with valid email/);
});

test('extractTaskPoints: handles bullet variants (-, *, •)', () => {
  const text = `WANTED:
- first point
* second point
• third point`;
  const result = extractTaskPoints(text);
  assert.equal(result.wanted.length, 3);
  assert.equal(result.wanted[0].text, 'first point');
  assert.equal(result.wanted[1].text, 'second point');
  assert.equal(result.wanted[2].text, 'third point');
});

test('extractTaskPoints: handles numbered list with periods', () => {
  const text = `WANTED:
1. first
2. second
3. third`;
  const result = extractTaskPoints(text);
  assert.equal(result.wanted.length, 3);
  assert.equal(result.wanted[0].index, 1);
  assert.equal(result.wanted[2].index, 3);
});

test('extractTaskPoints: handles numbered list with parentheses', () => {
  const text = `WANTED:
1) first
2) second`;
  const result = extractTaskPoints(text);
  assert.equal(result.wanted.length, 2);
  assert.equal(result.wanted[0].text, 'first');
});

test('extractTaskPoints: stops at blank line after section', () => {
  const text = `WANTED:
1. first
2. second

unrelated text`;
  const result = extractTaskPoints(text);
  assert.equal(result.wanted.length, 2);
});

test('extractTaskPoints: returns empty array when section absent', () => {
  const result = extractTaskPoints('no sections here');
  assert.deepEqual(result.wanted, []);
  assert.deepEqual(result.acceptance, []);
});

test('extractTaskPoints: case-insensitive header matching', () => {
  const text = `wanted:
1. lowercase
Acceptance:
- one criterion`;
  const result = extractTaskPoints(text);
  assert.equal(result.wanted.length, 1);
  assert.equal(result.acceptance.length, 1);
});

test('extractTaskPoints: ACCEPTANCE section extracts text only', () => {
  const text = `ACCEPTANCE:
1. criterion one
- criterion two`;
  const result = extractTaskPoints(text);
  assert.equal(result.acceptance.length, 2);
  assert.equal(result.acceptance[0].text, 'criterion one');
  assert.equal(result.acceptance[1].text, 'criterion two');
  assert.equal(result.acceptance[0].index, undefined);
});

test('extractTaskPoints: WANTED section extracts index and text', () => {
  const text = `WANTED:
1. point one
2. point two`;
  const result = extractTaskPoints(text);
  assert.equal(result.wanted.length, 2);
  assert.equal(result.wanted[0].index, 1);
  assert.equal(result.wanted[1].index, 2);
  assert.equal(result.wanted[0].text, 'point one');
});

test('extractTaskPoints: handles empty input', () => {
  const result = extractTaskPoints('');
  assert.deepEqual(result.wanted, []);
  assert.deepEqual(result.acceptance, []);
});

test('extractTaskPoints: handles null input', () => {
  const result = extractTaskPoints(null);
  assert.deepEqual(result.wanted, []);
  assert.deepEqual(result.acceptance, []);
});
