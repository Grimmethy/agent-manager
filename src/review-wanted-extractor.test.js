'use strict';

// review-wanted-extractor.js: extracts numbered WANTED points and ACCEPTANCE lines from task text.
// Tests cover extraction from various formats and edge cases.

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractWantedPoints, extractNumberedItems, extractAcceptanceLines } = require('./review-wanted-extractor.js');

test('extractWantedPoints: extracts numbered WANTED points and ACCEPTANCE lines', () => {
  const task = {
    promptContext: {
      rawText: `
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
- Lane model override switched back to Opus
`
    }
  };
  
  const result = extractWantedPoints(task);
  
  assert.equal(result.wanted.length, 6, 'should extract 6 WANTED points');
  assert.equal(result.wanted[0].number, 1);
  assert.equal(result.wanted[0].text, 'Pick any free cloud lane from the configured lanes');
  assert.equal(result.wanted[5].number, 6);
  assert.equal(result.wanted[5].text, 'Log the operation');
  
  assert.equal(result.acceptance.length, 3, 'should extract 3 ACCEPTANCE lines');
  assert.equal(result.acceptance[0], 'Lane model override changed to Sonnet');
  assert.equal(result.acceptance[2], 'Lane model override switched back to Opus');
});

test('extractWantedPoints: returns empty arrays when no WANTED section', () => {
  const task = {
    promptContext: {
      rawText: 'Just a regular task description with no special sections.'
    }
  };
  
  const result = extractWantedPoints(task);
  
  assert.equal(result.wanted.length, 0);
  assert.equal(result.acceptance.length, 0);
});

test('extractWantedPoints: falls back to task.text when no promptContext', () => {
  const task = {
    text: 'WANTED:\n1. First point\n2. Second point\n\nACCEPTANCE:\n- Done'
  };
  
  const result = extractWantedPoints(task);
  
  assert.equal(result.wanted.length, 2);
  assert.equal(result.acceptance.length, 1);
});

test('extractNumberedItems: handles different numbering styles', () => {
  const text = `
1. First with dot
2) Second with paren
3. Third with dot
`;
  
  const items = extractNumberedItems(text);
  
  assert.equal(items.length, 3);
  assert.equal(items[0].number, 1);
  assert.equal(items[1].number, 2);
  assert.equal(items[2].number, 3);
});

test('extractAcceptanceLines: handles AC: abbreviation', () => {
  const text = `
AC:
- First acceptance
- Second acceptance
`;
  
  const lines = extractAcceptanceLines(text);
  
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'First acceptance');
});

test('extractAcceptanceLines: stops at blank line', () => {
  const text = `
ACCEPTANCE:
- First item
- Second item

Some other text
`;
  
  const lines = extractAcceptanceLines(text);
  
  assert.equal(lines.length, 2);
});
