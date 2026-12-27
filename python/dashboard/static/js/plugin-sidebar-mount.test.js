'use strict';

// Plugin sidebar mount: an expanded sheet has its bar and one iframe before any tap; a collapsed sheet stays lazy (no iframe until the first tap);
// the first tap on an expanded sheet only collapses it and keeps the same single iframe; sendTextToChat adds no second iframe; with the controls
// script absent the iframe still shows.
// Fakes only: a tiny fake DOM, fake localStorage and a fake fetch. Nothing here reaches a network.
// Run: node --test python/dashboard/static/js/plugin-sidebar-mount.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SIDEBAR_SRC = fs.readFileSync(path.join(__dirname, 'sidebar-and-claude-panels.js'), 'utf8');
const CONTROLS_SRC = fs.readFileSync(path.join(__dirname, 'chat-layout-controls.js'), 'utf8');

const PLUGIN = { name: 'agent-manager-chat-plugin', slotKind: 'persistent-sidebar', active: true, url: 'http://127.0.0.1:1/', sidebarLabel: 'Chat', description: 'Chat', homePath: 'chat' };
const KEY = 'agentManagerPluginSidebar:agent-manager-chat-plugin';

function matches(el, sel) {
  const m = /^([a-z]*)(\.[\w-]+)?$/.exec(sel);
  if (!m || !(m[1] || m[2])) return false;
  if (m[1] && el.tag !== m[1]) return false;
  if (m[2] && !el.classList.contains(m[2].slice(1))) return false;
  return true;
}

function findAll(root, sel) {
  const out = [];
  const walk = (n) => { for (const c of n.children) { if (matches(c, sel)) out.push(c); walk(c); } };
  walk(root);
  return out;
}

function mkEl(tag) {
  const cls = new Set();
  const el = {
    tag, children: [], dataset: {}, disabled: false, hidden: false, textContent: '', title: '', src: '', type: '',
    classList: {
      contains: (c) => cls.has(c),
      toggle: (c, force) => { const on = force === undefined ? !cls.has(c) : !!force; if (on) cls.add(c); else cls.delete(c); return on; },
      add: (c) => cls.add(c),
      remove: (c) => cls.delete(c),
    },
    appendChild(c) { el.children.push(c); c.parent = el; return c; },
    remove() { if (el.parent) el.parent.children = el.parent.children.filter((x) => x !== el); },
    querySelector(sel) { return findAll(el, sel)[0] || null; },
    querySelectorAll(sel) { return findAll(el, sel); },
  };
  Object.defineProperty(el, 'className', {
    get: () => [...cls].join(' '),
    set: (v) => { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); },
  });
  return el;
}

function world({ stored = null, narrow = false, withControls = true, toStop = [] } = {}) {
  const store = new Map(stored === null ? [] : [[KEY, stored]]);
  const created = [];
  const layout = mkEl('div');
  const body = mkEl('body');
  const doc = {
    body,
    createElement(tag) { const el = mkEl(tag); created.push(el); return el; },
    getElementById(id) { return id === 'layout' ? layout : null; },
    querySelectorAll() { return []; },
    querySelector(sel) {
      const cls = sel.startsWith('.plugin-sidebar-toggle') ? 'plugin-sidebar-toggle' : 'plugin-sidebar';
      return created.find((e) => e.classList.contains(cls) && e.dataset.plugin === PLUGIN.name) || null;
    },
  };
  const calls = [];
  const state = { toStop, flags: { showAllChats: true, showMinis: true }, source: 'saved', warning: null, stopCount: toStop.length };
  const fakeFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (!opts.method || opts.method === 'GET') return { ok: true, status: 200, json: async () => state };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const fetchJson = async (url) => {
    if (url === '/api/plugins') return { plugins: [PLUGIN] };
    throw new Error('unexpected ' + url);
  };
  const ctx = vm.createContext({
    document: doc,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    window: { matchMedia: () => ({ matches: narrow }) },
    fetch: fakeFetch,
    fetchJson,
    console,
    setTimeout,
    setImmediate,
  });
  if (withControls) vm.runInContext(CONTROLS_SRC, ctx);
  vm.runInContext(SIDEBAR_SRC, ctx);
  return {
    store, calls, layout, created,
    mount: () => vm.runInContext('mountPersistentSidebarPlugins()', ctx),
    send: (text) => vm.runInContext('sendTextToChat(' + JSON.stringify(text) + ')', ctx),
    aside: () => created.find((e) => e.tag === 'aside'),
    toggle: () => created.find((e) => e.classList.contains('plugin-sidebar-toggle')),
  };
}

const iframes = (el) => findAll(el, 'iframe');

test('mount with a stored expanded choice: the sheet has its bar and exactly one iframe before any tap', async () => {
  const w = world({ stored: 'expanded' });
  await w.mount();
  const aside = w.aside();
  assert.equal(aside.classList.contains('sidebar-collapsed'), false);
  assert.equal(iframes(aside).length, 1);
  assert.equal(findAll(aside, '.layout-chats').length, 1);
});

test('the first tap on an expanded sheet collapses it and keeps the same single iframe', async () => {
  const w = world({ stored: 'expanded' });
  await w.mount();
  const aside = w.aside();
  const [before] = iframes(aside);
  w.toggle().onclick();
  assert.equal(aside.classList.contains('sidebar-collapsed'), true);
  assert.equal(w.store.get(KEY), 'collapsed');
  assert.equal(iframes(aside).length, 1);
  assert.equal(iframes(aside)[0], before);
});

test('mount with a stored collapsed choice creates no iframe and no bar; the first tap builds one iframe and expands', async () => {
  const w = world({ stored: 'collapsed' });
  await w.mount();
  const aside = w.aside();
  assert.equal(iframes(aside).length, 0);
  assert.equal(findAll(aside, '.layout-chats').length, 0);
  w.toggle().onclick();
  assert.equal(iframes(aside).length, 1);
  assert.equal(findAll(aside, '.layout-chats').length, 1);
  assert.equal(aside.classList.contains('sidebar-collapsed'), false);
});

test('with the controls script absent, an expanded sheet still gets exactly one iframe', async () => {
  const w = world({ stored: 'expanded', withControls: false });
  await w.mount();
  assert.equal(iframes(w.aside()).length, 1);
});

test('sendTextToChat on an already-built expanded sheet does not add a second iframe', async () => {
  const w = world({ stored: 'expanded' });
  await w.mount();
  await w.send('hello');
  assert.equal(iframes(w.aside()).length, 1);
  assert.equal(w.aside().classList.contains('sidebar-collapsed'), false);
});
