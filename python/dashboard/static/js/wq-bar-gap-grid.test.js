'use strict';

// Tests the .wq-bar spacing of work-queue-page.js: the gap is exactly 8px, and both button rows (filters and project scope) carry the class.
// Reads the page source only; no network, no server, no model call.
// Run: node --test python/dashboard/static/js/wq-bar-gap-grid.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, 'work-queue-page.js'), 'utf8');

test('the .wq-bar rule sets gap to exactly 8px', () => {
  const rule = source.match(/\.wq-bar\{[^}]*\}/);
  assert.ok(rule, 'the .wq-bar rule is in the page stylesheet');
  const gap = rule[0].match(/(?:^|[;{])gap:(\d+)px/);
  assert.ok(gap, 'the .wq-bar rule sets gap in px');
  assert.equal(gap[1], '8');
});

test('the filter row and the project-scope row both carry the wq-bar class', () => {
  const rows = source.split("make('div', 'wq-bar wq-scroll')").length - 1;
  assert.equal(rows, 2, `expected 2 wq-bar rows, found ${rows}`);
});
