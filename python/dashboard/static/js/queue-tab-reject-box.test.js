'use strict';
// Run: node --test python/dashboard/static/js/queue-tab-reject-box.test.js
// Reject on a needs-clarification row asks for an optional reason in a box on the page (friction row 2329): no confirm(), no prompt().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, 'queue-tab.js'), 'utf8');
const page = { console, URLSearchParams, DESIGN_DECISION_REASONS: [], escapeAttr: (s) => String(s).replace(/"/g, '&quot;') };
vm.createContext(page);
vm.runInContext(src, page);

test('the reason box has a text field, Send and Cancel, all at least 44 px tall', () => {
  const h = page.rejectBoxHtml('t-1');
  assert.match(h, /<input type="text" class="reject-reason"/);
  assert.match(h, /class="secondary reject-send-btn"[^>]*>Send<\/button>/);
  assert.match(h, /class="secondary reject-cancel-btn"[^>]*>Cancel<\/button>/);
  assert.equal((h.match(/min-height:44px/g) || []).length, 3);
});

test('the task id is escaped inside the box', () => {
  assert.doesNotMatch(page.rejectBoxHtml('a"b'), /aria-label="[^"]*a"b/);
});

test('a typed reason is sent trimmed as the archive body, a blank box sends no body', () => {
  assert.equal(JSON.stringify(page.rejectBody('  superseded: now in repo monocle-phone  ')), '{"reason":"superseded: now in repo monocle-phone"}');
  assert.equal(page.rejectBody('   '), undefined);
  assert.equal(page.rejectBody(undefined), undefined);
});

test('the needs-clarification Reject button opens the box and Send archives with the reason and no confirm text', () => {
  assert.match(src, /if \(state === 'needs-clarification'\) \{\s*btn\.onclick = \(e\) => \{[\s\S]*?postTaskAction\(state, btn\.dataset\.id, 'archive', null, rejectBody\(input\.value\), btn\.dataset\.project\)[\s\S]*?\breturn;\s*\}/);
});

test('Cancel puts the Reject button back without a request', () => {
  assert.match(src, /reject-cancel-btn'\)\.onclick = \(ev\) => \{ ev\.stopPropagation\(\); shell\.replaceWith\(btn\); \}/);
});

test('a tap inside the box does not open the row detail', () => {
  assert.match(src, /shell\.onclick = \(ev\) => ev\.stopPropagation\(\);/);
});
