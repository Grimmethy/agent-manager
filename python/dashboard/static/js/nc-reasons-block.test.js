'use strict';

// Run: node --test python/dashboard/static/js/nc-reasons-block.test.js
// The detail card of a parked decompose plan lists why review rejected it (nc-prior-reasons.js), one column that wraps at 375 px; task-detail-modal.js calls it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const NcPriorReasons = require('./nc-prior-reasons.js');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const parked = (extra = {}) => ({ needsClarification: { reason: 'decompose-plan-rejected', openQuestions: 'The plan was rejected 3 times' }, priorRejectionFeedback: ['piece 2 has no test', 'a <b>deliverable</b> has no piece'], ...extra });

test('a parked decompose plan lists every rejection reason, escaped, in one ordered list', () => {
  const html = NcPriorReasons.block(parked(), esc);
  assert.match(html, /Why review rejected the plan/);
  assert.equal((html.match(/<li /g) || []).length, 2);
  assert.match(html, /piece 2 has no test/);
  assert.match(html, /a &lt;b&gt;deliverable&lt;\/b&gt; has no piece/);
  assert.doesNotMatch(html, /<b>/);
});

test('the list is one column that wraps inside the card at 375 px', () => {
  const html = NcPriorReasons.block(parked(), esc);
  assert.match(html, /max-width:100%/);
  assert.match(html, /overflow-wrap:anywhere/);
  assert.doesNotMatch(html, /white-space:nowrap|display:flex|<table/);
});

test('other reasons, no reasons and bad input give nothing; blanks and repeats are dropped', () => {
  assert.equal(NcPriorReasons.block(parked({ needsClarification: { reason: 'design-decision' } }), esc), '');
  assert.equal(NcPriorReasons.block(parked({ priorRejectionFeedback: [] }), esc), '');
  assert.equal(NcPriorReasons.block(null, esc), '');
  assert.equal(NcPriorReasons.block(parked({ priorRejectionFeedback: 'text' }), esc), '');
  assert.deepEqual(NcPriorReasons.list({ priorRejectionFeedback: [' a ', 'a', '', 3, null, 'b'] }), ['a', 'b']);
});

test('the task detail card calls the block right after the open questions, and the page loads the script before the modal', () => {
  const src = fs.readFileSync(path.join(__dirname, 'task-detail-modal.js'), 'utf8');
  assert.match(src, /escapeHtmlBright\(nc\.openQuestions \|\| ''\)\}<\/div>\$\{typeof NcPriorReasons === 'undefined' \? '' : NcPriorReasons\.block\(task, escapeHtmlBright\)\}`;/);
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');
  assert.ok(page.indexOf('/static/js/nc-prior-reasons.js') > -1 && page.indexOf('/static/js/nc-prior-reasons.js') < page.indexOf('/static/js/task-detail-modal.js'), 'loaded before the modal script');
});
