'use strict';

// Tests for review-wanted-extractor.js: verify extraction of numbered WANTED points and
// ACCEPTANCE lines from task text.

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractWantedPoints, extractNumberedItems, extractAcceptanceLines } = require('../src/review-wanted-extractor.js');

test('extractNumberedItems: parses numbered list with periods', () => {
  const text = `1. First point
2. Second point
3. Third point`;
  const items = extractNumberedItems(text);
  assert.equal(items.length, 3);
  assert.equal(items[0].number, 1);
  assert.equal(items[0].text, 'First point');
  assert.equal(items[1].number, 2);
  assert.equal(items[2].text, 'Third point');
});

test('extractNumberedItems: parses numbered list with parentheses', () => {
  const text = `1) First
2) Second`;
  const items = extractNumberedItems(text);
  assert.equal(items.length, 2);
  assert.equal(items[0].number, 1);
  assert.equal(items[1].number, 2);
});

test('extractNumberedItems: handles continuation lines', () => {
  const text = `1. First point
  with continuation
2. Second point`;
  const items = extractNumberedItems(text);
  assert.equal(items.length, 2);
  assert.ok(items[0].text.includes('continuation'));
});

test('extractAcceptanceLines: parses ACCEPTANCE header with bullet points', () => {
  const text = `ACCEPTANCE:
- First criterion
- Second criterion`;
  const lines = extractAcceptanceLines(text);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'First criterion');
  assert.equal(lines[1], 'Second criterion');
});

test('extractAcceptanceLines: parses ACCEPTANCE with checkmarks', () => {
  const text = `Acceptance:
✓ First
✓ Second`;
  const lines = extractAcceptanceLines(text);
  assert.equal(lines.length, 2);
});

test('extractWantedPoints: extracts from promptContext.rawText', () => {
  const task = {
    promptContext: {
      rawText: `WANTED:
1. Do thing one
2. Do thing two
3. Do thing three

ACCEPTANCE:
- Criterion one
- Criterion two`
    }
  };
  const result = extractWantedPoints(task);
  assert.equal(result.wanted.length, 3);
  assert.equal(result.acceptance.length, 2);
});

test('extractWantedPoints: falls back to task.text', () => {
  const task = {
    text: `1. Point one
2. Point two`
  };
  const result = extractWantedPoints(task);
  assert.equal(result.wanted.length, 2);
});

test('extractWantedPoints: falls back to task.title', () => {
  const task = {
    title: `1. Only point`
  };
  const result = extractWantedPoints(task);
  assert.equal(result.wanted.length, 1);
});

test('FF-18 fixture: extracts 6 WANTED points', () => {
  const task = {
    promptContext: {
      rawText: `FF-18: Pick ANY free cloud lane, switch its model override to Sonnet (then Opus), pin, switch it back when the task leaves drafting.

WANTED:
1. Pick any free cloud lane from the configured lanes
2. Switch the lane's model override to Sonnet
3. Pin the lane
4. Switch the lane back to Opus when the task leaves drafting
5. Verify the switch happened
6. Log the operation

ACCEPTANCE:
- Lane model override changed to Sonnet
- Lane pinned
- Lane model override switched back to Opus`
    }
  };
  const result = extractWantedPoints(task);
  assert.equal(result.wanted.length, 6);
  assert.equal(result.wanted[0].number, 1);
  assert.equal(result.wanted[5].number, 6);
  assert.equal(result.acceptance.length, 3);
});

test('extractWantedPoints: handles empty text', () => {
  const task = {};
  const result = extractWantedPoints(task);
  assert.equal(result.wanted.length, 0);
  assert.equal(result.acceptance.length, 0);
});
