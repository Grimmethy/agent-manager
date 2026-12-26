'use strict';
// critical-lines.js renderCriticalLines: each row shows its position as text ("1. ") before the line, and a row with no number is unchanged.
// A stub document and container: no network, no files.
const test = require('node:test');
const assert = require('node:assert/strict');
const { criticalLines, renderCriticalLines } = require('./critical-lines.js');

function stubDoc() {
  const make = (tag) => ({
    tag, className: '', textContent: '', style: {}, children: [],
    appendChild(c) { this.children.push(c); return c; },
  });
  return { createElement: make, createTextNode: (t) => ({ tag: '#text', textContent: t, children: [] }) };
}

function stubContainer() {
  return { children: [], appendChild(c) { this.children.push(c); return c; }, replaceChildren() { this.children = []; } };
}

test('each row shows its number as text before the line', () => {
  const items = [
    { type: 'task', id: 'T-old', setAt: '2026-12-01T10:00:00Z', position: 1 },
    { type: 'task', id: 'T-new', setAt: '2026-12-03T10:00:00Z', position: 2 },
  ];
  const lines = criticalLines(items, []);
  const c = renderCriticalLines(stubContainer(), lines, stubDoc(), [1, 2]);
  assert.equal(c.children.length, 2);
  assert.equal(c.children[0].children[0].textContent, '1. ');
  assert.equal(c.children[1].children[0].textContent, '2. ');
  assert.equal(c.children[0].children[1].textContent, 'Critical: task T-old · task none · lane none');
});

test('a row with no number is drawn as before (plain text, no number element)', () => {
  const c = renderCriticalLines(stubContainer(), ['Critical: idle'], stubDoc());
  assert.equal(c.children[0].textContent, 'Critical: idle');
  assert.equal(c.children[0].children.length, 0);
});
