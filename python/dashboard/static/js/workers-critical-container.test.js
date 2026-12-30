'use strict';

// The Workers view markup holds exactly one #critical-lines-container, above the lane cards, and the banner is painted after that markup is written.
// Run: node --test python/dashboard/static/js/workers-critical-container.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');

test('Workers view markup holds exactly one critical-lines-container, above the lane cards', () => {
  const needle = 'id="critical-lines-container"';
  assert.equal(src.split(needle).length - 1, 1);
  const at = src.indexOf(needle);
  const cards = src.indexOf('shown.map(inst =>');
  assert.ok(at > 0 && cards > at, 'container must precede the lane cards');
});

test('the critical banner is painted after the view markup is written', () => {
  const write = src.indexOf('main.innerHTML = ownerHoldsStrip');
  const paint = src.indexOf('  criticalPaint();', write);
  assert.ok(write > 0 && paint > write, 'criticalPaint() must run after main.innerHTML is set');
});

test('empty and unreadable states use the spec texts', () => {
  const { criticalLines } = require('./critical-lines.js');
  assert.deepEqual(criticalLines([], []), ['Critical: idle']);
  assert.match(src, /paintCriticalLines\(\['Critical: unavailable'\], \[\]\)/);
});
