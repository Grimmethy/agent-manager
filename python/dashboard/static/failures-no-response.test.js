'use strict';

// Tests for failures-no-response.js (the no-response row builder). Pure function, no DOM.
// Run: node --test python/dashboard/static/failures-no-response.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildNoResponseRows } = require('./failures-no-response.js');

test('two input rows produce two nr-row entries, one per open finding', () => {
  const html = buildNoResponseRows({
    rows: [
      { what_failed: 'A broke', sightings: 3, fix_task_id: 'T-1', stage: 'review', merged: false, link: '/tasks/T-1' },
      { what_failed: 'B broke', sightings: 1, fix_task_id: 'T-2', stage: 'done', merged: false, link: 'https://example.com/T-2' },
    ],
    open_count: 2,
    skipped_lines: 0,
  });
  assert.equal(html.split('class="nr-row"').length - 1, 2);
});

test('rows: [] returns an empty string', () => {
  assert.equal(buildNoResponseRows({ rows: [], open_count: 0, skipped_lines: 0 }), '');
});

test('a response with no rows key returns an empty string', () => {
  assert.equal(buildNoResponseRows({ open_count: 0 }), '');
  assert.equal(buildNoResponseRows(null), '');
});

test('merged true shows merged and merged false shows open', () => {
  const merged = buildNoResponseRows({ rows: [{ what_failed: 'x', merged: true, link: '/t' }] });
  assert.match(merged, />merged</);
  assert.doesNotMatch(merged, />open</);
  const open = buildNoResponseRows({ rows: [{ what_failed: 'x', merged: false, link: '/t' }] });
  assert.match(open, />open</);
  assert.doesNotMatch(open, />merged</);
});

test('output contains only text and links: no button, input, or select', () => {
  const html = buildNoResponseRows({
    rows: [{ what_failed: 'x', sightings: 2, fix_task_id: 'T-9', stage: 'review', merged: false, link: '/t' }],
  });
  assert.doesNotMatch(html, /<button/);
  assert.doesNotMatch(html, /<input/);
  assert.doesNotMatch(html, /<select/);
});

test('a script tag in what_failed is escaped and no raw script element appears', () => {
  const html = buildNoResponseRows({
    rows: [{ what_failed: '<script>alert(1)</script>', merged: false, link: '/t' }],
  });
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /&lt;script&gt;/);
});

test('a javascript: link produces no href', () => {
  const html = buildNoResponseRows({
    rows: [{ what_failed: 'x', merged: false, link: 'javascript:alert(1)' }],
  });
  assert.doesNotMatch(html, /href=/);
  assert.doesNotMatch(html, /javascript:/i);
});
