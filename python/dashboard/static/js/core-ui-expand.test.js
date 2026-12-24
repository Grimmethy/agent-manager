'use strict';
// Run: node --test python/dashboard/static/js/core-ui-expand.test.js
// FF-4: the phone expand overlay. Loads core-ui.js and nav-sections.js into a vm with a tiny stub DOM (no jsdom in this repo).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dir = __dirname;
const navSrc = fs.readFileSync(path.join(dir, 'nav-sections.js'), 'utf8');
const coreSrc = fs.readFileSync(path.join(dir, 'core-ui.js'), 'utf8');

const t = (key) => ({ key, label: key });
const leaves = (keys) => keys.map(t);
const TABS = [
  ...leaves(['project', 'workers', 'hardware', 'models', 'joblist', 'plugins', 'deepdive', 'discovery', 'brain-dump', 'filed', 'hygiene', 'concepts', 'reports', 'tokenfold', 'triggers']),
  { group: 'Forges', children: leaves(['promptforge', 'adforge', 'scriptforge', 'characterforge', 'postforge', 'cutforge', 'voiceforge', 'storyforge', 'videoforge', 'sceneforge', 'stageforge', 'sparforge', 'kaggleforge', 'journalforge', 'gpu-broker', 'annieforge', 'recipeforge', 'intakereel', 'uiforge']) },
  t('branches'), t('adhoc'),
  { group: 'Job Status', children: leaves(['workqueue', 'pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'awaiting-confirm', 'coordinating', 'done']) },
  ...leaves(['secondbrain', 'agent-manager-wiki', 'wikiforge-wiki', 'propertyforager-wiki', 'books', 'fsbo-callsheet', 'inventory', 'trade-calculator', 'mailroom']),
];

function makeEl(tag) {
  const el = {
    tagName: tag, id: '', className: '', textContent: '', innerHTML: '', title: '', type: '', onclick: null,
    style: { cssText: '' }, children: [], parentNode: null, attrs: {},
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; },
    insertBefore(c, ref) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k]; },
    addEventListener() {},
  };
  return el;
}

function buildEnv({ narrow }) {
  const byId = new Map();
  const body = makeEl('body');
  const container = makeEl('div');
  const nav = makeEl('div'); nav.id = 'nav';
  byId.set('nav', nav);
  container.appendChild(nav);
  body.appendChild(container);
  const document = {
    body,
    getElementById: (id) => {
      if (id === 'nav-expand-btn') { const f = findById(body, id); return f; }
      if (id === 'nav-expand-overlay') return findById(body, id);
      return byId.get(id) || findById(body, id) || null;
    },
    createElement: (t) => makeEl(t),
    addEventListener() {},
  };
  const mq = { matches: narrow, addEventListener(_t, fn) { mq.listener = fn; } };
  const switched = [];
  const ctx = {
    document, window: { matchMedia: () => mq }, console, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetchJson: async () => ({}), escapeHtml: (s) => String(s), counts: {}, activeTab: 'workers',
    TABS, navTabPlainLabel: (t) => t.label, switchToTab: (k) => switched.push(k), navTabIcon: () => '', navTabGlyph: () => 'x',
    severityForTab: () => null, TAB_COUNT_SEVERITY_THRESHOLDS: {}, renderTabButton: (t) => makeEl('button'), setTimeout, clearTimeout, Date,
    counts_: null, switched,
  };
  ctx.window.document = document;
  vm.createContext(ctx);
  vm.runInContext(navSrc, ctx);
  vm.runInContext(coreSrc, ctx);
  // core-ui.js declares its own top-level `let TABS = []`; point it at the fixture.
  vm.runInContext('TABS = ' + JSON.stringify(TABS), ctx);
  // core-ui.js declares its own switchToTab; replace it with a recorder so a tab pick is observable without real navigation.
  ctx.__switched = switched;
  // Quick select ranking (normally fetched from /api/nav/state); one key so the Quick select section exists.
  vm.runInContext("navQuickKeys = ['workers']", ctx);
  vm.runInContext('switchToTab = (k) => { __switched.push(k); }', ctx);
  return { ctx, document, nav, body, mq, container };
}

function findById(el, id) {
  if (el.id === id) return el;
  for (const c of el.children) { const f = findById(c, id); if (f) return f; }
  return null;
}
function collectText(el) {
  let out = el.textContent || '';
  for (const c of el.children) out += ' ' + collectText(c);
  return out;
}
function collectButtons(el, acc = []) {
  if (el.tagName === 'button' && el.id !== 'nav-expand-btn') acc.push(el);
  for (const c of el.children) collectButtons(c, acc);
  return acc;
}

test('FF-4: the expand overlay is mounted on body, not inside #nav, and lists every tab in section order with Quick select first', () => {
  const env = buildEnv({ narrow: true });
  env.ctx.renderNav();
  const btn = env.document.getElementById('nav-expand-btn');
  assert.ok(btn, 'expand button exists on a narrow screen');
  assert.equal(btn.parentNode, env.container, 'button is a sibling of #nav');
  assert.notEqual(btn.parentNode, env.nav);
  btn.onclick();
  const overlay = env.document.getElementById('nav-expand-overlay');
  assert.ok(overlay, 'overlay is open');
  assert.equal(overlay.parentNode, env.body, 'overlay parent is document.body');
  assert.equal(env.nav.children.some((c) => c === overlay), false, 'overlay is not inside #nav');
  const labels = collectButtons(overlay).map((b) => b.textContent);
  const expected = env.ctx.navBuildSections().flatMap((s) => (s.items || []).concat((s.subgroups || []).flatMap((g) => g.items || []))).map((t) => t.label);
  // expected comes from the vm realm (different Array prototype); normalise it so deepEqual compares values.
  assert.deepEqual(labels, JSON.parse(JSON.stringify(expected)), 'every tab, in the desktop sidebar order');
  assert.equal(env.ctx.navBuildSections()[0].key, 'quick', 'Quick select is first');
});

test('FF-4: crossing to desktop closes the overlay and removes the button', () => {
  const env = buildEnv({ narrow: true });
  env.ctx.renderNav();
  env.document.getElementById('nav-expand-btn').onclick();
  assert.ok(env.document.getElementById('nav-expand-overlay'));
  env.mq.matches = false;
  env.mq.listener();
  assert.equal(env.document.getElementById('nav-expand-overlay'), null, 'overlay closed');
  assert.equal(env.document.getElementById('nav-expand-btn'), null, 'button removed');
});

test('FF-4: a tab pick closes the overlay and switches to that tab', () => {
  const env = buildEnv({ narrow: true });
  env.ctx.renderNav();
  env.document.getElementById('nav-expand-btn').onclick();
  const first = collectButtons(env.document.getElementById('nav-expand-overlay'))[0];
  first.onclick();
  assert.equal(env.document.getElementById('nav-expand-overlay'), null);
  assert.deepEqual(env.ctx.switched, ['workers']);
});
