'use strict';

// Run: node --test python/dashboard/static/js/repeat-hold.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { repeatHoldHtml } = require('./repeat-hold.js');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

test('a held task shows held ×N with the reason, escaped, in a line that wraps', () => {
  const html = repeatHoldHtml({ _repeatHold: { count: 4, reason: 'plan <b>cites</b> a missing file' } }, esc);
  assert.match(html, /held ×4/);
  assert.match(html, /plan &lt;b&gt;cites/);
  assert.match(html, /overflow-wrap:anywhere/);
  assert.match(html, /max-width:100%/);
  assert.doesNotMatch(html, /nowrap|\dpx/);
});

test('a task that is not held shows nothing', () => {
  for (const t of [null, {}, { _repeatHold: null }, { _repeatHold: { reason: 'x' } }]) assert.equal(repeatHoldHtml(t, esc), '');
});

test('the page loads the script before the card, and the card calls it', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../templates/index.html'), 'utf8');
  assert.ok(page.indexOf('/static/js/repeat-hold.js') > 0 && page.indexOf('/static/js/repeat-hold.js') < page.indexOf('/static/js/task-detail-modal.js'));
  assert.match(fs.readFileSync(path.join(__dirname, 'task-detail-modal.js'), 'utf8'), /repeatHoldHtml\(task, escapeHtmlBright\)/);
});
