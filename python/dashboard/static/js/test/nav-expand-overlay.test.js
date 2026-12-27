// Run: node --test python/dashboard/static/js/test/nav-expand-overlay.test.js
// In-memory DOM stub only: no jsdom, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExpandOverlay, buildExpandOverlaySections } from '../nav-expand-overlay.js';
import { buildNavSections, navSectionTabs } from '../nav-sections.js';

function makeNode(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    type: '',
    textContent: '',
    dataset: {},
    children: [],
    parentNode: null,
    listeners: {},
    appendChild(c) {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      this.children.push(c);
      return c;
    },
    removeChild(c) {
      this.children = this.children.filter((x) => x !== c);
      c.parentNode = null;
      return c;
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
    },
    contains(node) {
      for (let n = node; n; n = n.parentNode) if (n === this) return true;
      return false;
    },
  };
}

const doc = makeNode('#document');
const find = (n, id) => {
  if (n.id === id) return n;
  for (const c of n.children) {
    const f = find(c, id);
    if (f) return f;
  }
  return null;
};
doc.getElementById = (id) => find(doc, id);
doc.createElement = (tag) => makeNode(tag);
doc.head = doc.appendChild(makeNode('head'));
doc.body = doc.appendChild(makeNode('body'));
globalThis.document = doc;

// Like a real click: the path is fixed up front, then each listener on the path runs in bubbling order.
function click(target) {
  const ev = { type: 'click', target };
  const path = [];
  for (let n = target; n; n = n.parentNode) path.push(n);
  for (const n of path) for (const fn of (n.listeners.click || []).slice()) fn(ev);
  return ev;
}

function allNodes(n, out = []) {
  out.push(n);
  for (const c of n.children) allNodes(c, out);
  return out;
}

const TABS = [
  { key: 'featureforge', label: 'Feature Forge' },
  { key: 'workqueue', label: 'Work queue' },
  { key: 'brain-dump', label: 'Brain dump' },
  { key: 'books', label: 'Books' },
  { key: 'promptforge', label: 'Prompt forge' },
  { key: 'hardware', label: 'Hardware' },
  { key: 'zzz-extra', label: 'Extra' },
];
const QUICK_KEYS = ['hardware', 'books'];

function fixture() {
  const sections = buildNavSections(TABS, { quickKeys: QUICK_KEYS });
  const overlay = buildExpandOverlay(sections, { onPick: () => {} });
  return { sections, overlay };
}

test('overlay lists every buildNavSections tab, in the same order, with Quick select first', () => {
  const { sections, overlay } = fixture();
  const rendered = overlay.el.children; // one <section> per section
  assert.equal(rendered.length, sections.length);
  sections.forEach((section, i) => {
    const list = rendered[i].children.find((c) => c.tagName === 'UL');
    const keys = list.children.map((li) => li.children[0].dataset.key);
    assert.deepEqual(keys, navSectionTabs(section).map((t) => t.key));
  });
  assert.equal(sections[0].key, 'quick');
  assert.equal(rendered[0].children[0].textContent, 'Quick select');
});

test('buildExpandOverlaySections keeps buildNavSections order', () => {
  assert.deepEqual(
    buildExpandOverlaySections(TABS, QUICK_KEYS).map((s) => s.key),
    buildNavSections(TABS, { quickKeys: QUICK_KEYS }).map((s) => s.key),
  );
});

test('overlay closes on a tab pick and reports the key', () => {
  const picked = [];
  const sections = buildNavSections(TABS, { quickKeys: QUICK_KEYS });
  const overlay = buildExpandOverlay(sections, { onPick: (k) => picked.push(k) });
  overlay.open();
  assert.equal(overlay.isOpen(), true);
  assert.equal(doc.body.children.includes(overlay.el), true);
  const btn = allNodes(overlay.el).find((n) => n.tagName === 'BUTTON' && n.dataset.key === 'books');
  click(btn);
  assert.deepEqual(picked, ['books']);
  assert.equal(overlay.isOpen(), false);
  assert.equal(doc.body.children.includes(overlay.el), false);
});

test('overlay closes on an outside tap', () => {
  const { overlay } = fixture();
  const outside = makeNode('button');
  doc.body.appendChild(outside);
  overlay.open();
  assert.equal(overlay.isOpen(), true);
  click(outside);
  assert.equal(overlay.isOpen(), false);
  assert.equal(doc.body.children.includes(overlay.el), false);
});

test('a tap inside the overlay (not on a tab) does not close it', () => {
  const { overlay } = fixture();
  overlay.open();
  const heading = allNodes(overlay.el).find((n) => n.tagName === 'H3');
  click(heading);
  assert.equal(overlay.isOpen(), true);
  overlay.close();
});

test('a second toggle closes the overlay, the first toggle opens it', () => {
  const { overlay } = fixture();
  const button = makeNode('button');
  button.addEventListener('click', (ev) => overlay.toggle(ev));
  doc.body.appendChild(button);
  click(button);
  assert.equal(overlay.isOpen(), true);
  click(button);
  assert.equal(overlay.isOpen(), false);
  assert.equal(doc.body.children.includes(overlay.el), false);
});

test('open and close are idempotent, empty sections and a missing onPick do not crash', () => {
  const overlay = buildExpandOverlay([], {});
  overlay.close();
  overlay.open();
  overlay.open();
  assert.equal(doc.body.children.filter((c) => c === overlay.el).length, 1);
  overlay.close();
  overlay.close();
  assert.equal(overlay.isOpen(), false);
});
