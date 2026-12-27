'use strict';

// critical-lines.js: one line per critical item with its task and lane, or 'Critical: idle'. Literal inputs and a stub document: no network, no files.
// Run: node --test python/dashboard/static/js/critical-lines.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { criticalLines, renderCriticalLines } = require('./critical-lines.js');

function stubDoc() {
  return { createElement: (tag) => ({ tagName: tag.toUpperCase(), style: {}, textContent: '', className: '' }) };
}
function stubContainer() {
  const c = { children: [{ textContent: 'old' }] };
  c.replaceChildren = () => { c.children = []; };
  c.appendChild = (el) => { c.children.push(el); return el; };
  return c;
}

test('nothing critical: one idle line, rendered as one element', () => {
  assert.deepEqual(criticalLines([], []), ['Critical: idle']);
  assert.deepEqual(criticalLines(null, null), ['Critical: idle']);
  const c = renderCriticalLines(stubContainer(), criticalLines([], []), stubDoc());
  assert.equal(c.children.length, 1);
  assert.equal(c.children[0].textContent, 'Critical: idle');
});

test('one line per item in item order, using the latest claim of each', () => {
  const items = [{ type: 'feature', id: 'feat-a' }, { type: 'task', id: 'adhoc-b-1' }];
  const claims = [
    { ts: '2026-12-22T10:00:00Z', taskId: 'adhoc-a-1', lane: 'wok-cloud', critical: 'feature feat-a' },
    { ts: '2026-12-22T11:00:00Z', taskId: 'adhoc-a-2', lane: 'grimm-escalation', critical: 'feature feat-a' },
    { ts: '2026-12-22T09:00:00Z', taskId: 'adhoc-b-1', lane: 'wok-cloud', critical: 'task adhoc-b-1' },
    { ts: '2026-12-22T12:00:00Z', taskId: 'x', lane: 'y', critical: 'task other' },
  ];
  assert.deepEqual(criticalLines(items, claims), [
    'Critical: feature feat-a · task adhoc-a-2 · lane grimm-escalation',
    'Critical: task adhoc-b-1 · task adhoc-b-1 · lane wok-cloud',
  ]);
});

test('an item with no claim says task none and lane none', () => {
  assert.deepEqual(criticalLines([{ type: 'task', id: 't1' }], []), ['Critical: task t1 · task none · lane none']);
});

test('rendered lines are plain text that wraps inside 375 px', () => {
  const lane = 'l'.repeat(60);
  const lines = criticalLines([{ type: 'task', id: '<b>t</b>' }, { type: 'feature', id: 'f' }], [{ ts: 1, taskId: 't', lane, critical: 'task <b>t</b>' }]);
  const c = renderCriticalLines(stubContainer(), lines, stubDoc());
  assert.equal(c.children.length, 2);
  assert.equal(c.children[0].textContent, `Critical: task <b>t</b> · task t · lane ${lane}`);
  for (const el of c.children) {
    assert.equal(el.tagName, 'DIV');
    assert.equal(el.style.overflowWrap, 'anywhere');
    assert.equal(el.style.whiteSpace, 'normal');
  }
  const src = fs.readFileSync(path.join(__dirname, 'critical-lines.js'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(src, /innerHTML|setInterval|setTimeout|fetch\(/);
  assert.match(src, /\.textContent = /);
});
