'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ns = require('./nav-sections.js');
const drag = require('./nav-drag.js');

const t = (key) => ({ key, label: key });
const TABS = () => ['workers', 'adhoc', 'branches', 'hardware', 'models', 'books', 'mailroom'].map(t);
const keysOf = (s) => ns.navSectionTabs(s).map((x) => x.key);
const sec = (sections, key) => sections.find((s) => s.key === key);

test('no saved order leaves the default', () => {
  const base = ns.buildNavSections(TABS());
  assert.deepEqual(ns.applyNavOrder(base, null), base);
  assert.deepEqual(ns.buildNavSections(TABS(), { order: {} }).map((s) => s.key), base.map((s) => s.key));
});

test('a saved order reorders tabs inside a section and sections', () => {
  const order = { sections: ['system', 'work'], tabs: { work: ['branches', 'workers', 'adhoc'] } };
  const s = ns.buildNavSections(TABS(), { order });
  assert.deepEqual(keysOf(sec(s, 'work')), ['adhoc', 'branches', 'workers'].sort((a, b) => ['branches', 'workers', 'adhoc'].indexOf(a) - ['branches', 'workers', 'adhoc'].indexOf(b)));
  assert.deepEqual(s.map((x) => x.key).slice(0, 2), ['system', 'work']);
});

test('a new tab (not in the saved list) goes after the saved ones in its home section', () => {
  const s = ns.buildNavSections(TABS(), { order: { sections: [], tabs: { work: ['workers'] } } });
  assert.deepEqual(keysOf(sec(s, 'work')), ['workers', 'branches', 'adhoc']);
});

test('a removed tab (saved but gone) is skipped; a tab saved under another section is ignored there', () => {
  const s = ns.buildNavSections(TABS(), { order: { sections: ['gone-section'], tabs: { work: ['ghost', 'workers', 'hardware', 'adhoc'] } } });
  assert.deepEqual(keysOf(sec(s, 'work')), ['workers', 'adhoc', 'branches']);
  assert.ok(!keysOf(sec(s, 'work')).includes('hardware'));
  assert.ok(keysOf(sec(s, 'system')).includes('hardware'));
});

test('Quick select stays first whatever the order says', () => {
  const s = ns.buildNavSections(TABS(), { quickKeys: ['workers'], order: { sections: ['system', 'quick', 'work'], tabs: { quick: ['x'] } } });
  assert.equal(s[0].key, 'quick');
  assert.equal(s[1].key, 'system');
});

test('drag helpers: order from sections, move, and the same-section rule', () => {
  const s = ns.buildNavSections(TABS(), { quickKeys: ['workers'] });
  const o = drag.navOrderFromSections(s);
  assert.ok(!o.sections.includes('quick'));
  const moved = drag.navOrderAfterDrop(s, { kind: 'tab', key: 'branches', group: 'work' }, { kind: 'tab', key: 'adhoc', group: 'work' }, false);
  assert.deepEqual(moved.tabs.work.slice(0, 2), ['branches', 'adhoc']);
  assert.equal(drag.navOrderAfterDrop(s, { kind: 'tab', key: 'branches', group: 'work' }, { kind: 'tab', key: 'hardware', group: 'system' }, false), null);
});

test('nav-drag.js has no interval and posts to /api/nav/order', () => {
  const src = fs.readFileSync(path.join(__dirname, 'nav-drag.js'), 'utf8');
  assert.ok(!/setInterval/.test(src));
  assert.ok(src.includes('/api/nav/order'));
  assert.equal((src.match(/setTimeout\(/g) || []).length, 1);
});
