'use strict';

// The chat sidebar's show/hide controls on the host page: the pure decisions, the bar with fakes, and the wiring in sidebar-and-claude-panels.js.
// Fakes only: a tiny fake DOM, a fake fetch and a fake iframe window; nothing here reaches a network or a real chat.
// Run: node --test python/dashboard/static/js/chat-layout-controls.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'chat-layout-controls.js'), 'utf8');
const PANELS = fs.readFileSync(path.join(__dirname, 'sidebar-and-claude-panels.js'), 'utf8');
const HTML = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');

function mkEl(tag) {
  const cls = new Set();
  const el = { tag, children: [], dataset: {}, disabled: false, textContent: '',
    classList: { contains: (c) => cls.has(c), toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : f; on ? cls.add(c) : cls.delete(c); return on; } },
    appendChild(c) { el.children.push(c); return c; }, remove() {}, querySelector: () => null, querySelectorAll: () => [] };
  Object.defineProperty(el, 'className', { get: () => [...cls].join(' '), set: (v) => { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); } });
  return el;
}
const doc = { createElement: mkEl };
const ctx = () => vm.createContext({ console });
function pure() { const c = ctx(); vm.runInContext(SRC, c); return c; }

const GOOD = (a, m, extra) => ({ flags: { showAllChats: a, showMinis: m }, source: 'saved', warning: null, ...extra });

test('labels follow the flags; update flips exactly one flag; an unknown kind changes nothing', () => {
  const c = pure();
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('chatLayoutLabels({showAllChats:true,showMinis:true})', c))), { chats: 'Hide chats', minis: 'Hide minis' });
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('chatLayoutLabels({showAllChats:false,showMinis:false})', c))), { chats: 'Show chats', minis: 'Show minis' });
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('chatLayoutUpdate("chats",{showAllChats:true,showMinis:false})', c))), { showAllChats: false });
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('chatLayoutUpdate("minis",{showAllChats:true,showMinis:false})', c))), { showMinis: true });
  assert.equal(vm.runInContext('chatLayoutUpdate("other",{})', c), null);
});

test('read: a good 200 gives the flags and a warning; anything else gives the shown defaults and says why', () => {
  const c = pure(); c.g = GOOD; c.bad = [[500, null], [0, null], [200, {}], [200, { flags: { showAllChats: 1, showMinis: true } }], [500, GOOD(false, false)]];
  const out = vm.runInContext('({ good: chatLayoutRead(200, {flags:{showAllChats:false,showMinis:true}, warning:"w"}), bad: [[500,null],[0,null],[200,{}],[200,{flags:{showAllChats:1,showMinis:true}}],[500,{flags:{showAllChats:false,showMinis:false}}]].map(([s,b]) => chatLayoutRead(s,b)) })', c);
  assert.deepEqual(JSON.parse(JSON.stringify(out.good)), { flags: { showAllChats: false, showMinis: true }, note: 'w' });
  const whys = ['HTTP 500', 'no answer from the chat plugin', 'HTTP 200', 'HTTP 200', 'HTTP 500'];
  out.bad.forEach((r, i) => { assert.deepEqual(JSON.parse(JSON.stringify(r.flags)), { showAllChats: true, showMinis: true }); assert.match(r.note, /^Could not read the show\/hide setting/); assert.ok(r.note.includes(whys[i]), whys[i]); });
});

test('outcome: only a 200 with both flags is ok; a refusal names its reason, else the HTTP status, else no answer', () => {
  const c = pure();
  const o = (s, b) => JSON.parse(JSON.stringify(vm.runInContext('chatLayoutOutcome(' + JSON.stringify(s) + ',' + JSON.stringify(b) + ')', c)));
  assert.deepEqual(o(200, GOOD(false, true)), { ok: true, flags: { showAllChats: false, showMinis: true }, note: null });
  assert.deepEqual(o(400, { ok: false, reason: 'unknown setting: x' }), { ok: false, note: 'Not changed: unknown setting: x.' });
  assert.equal(o(502, null).note, 'Not changed: HTTP 502.');
  assert.equal(o(0, null).note, 'Not changed: no answer from the chat plugin.');
  assert.equal(o(500, GOOD(true, true)).ok, false);
});

// ---- the bar ----

function world({ get = GOOD(true, true), getStatus = 200, post = null } = {}) {
  const c = ctx(); vm.runInContext(SRC, c);
  const calls = []; const posted = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, opts });
    if (opts.method === 'GET') return { status: getStatus, json: async () => get };
    const r = typeof post === 'function' ? post(opts) : post;
    if (r === 'throw') throw new Error('down');
    return { status: r.status, json: async () => r.body };
  };
  const frame = { contentWindow: { postMessage: (m, o) => posted.push([m, o]) } };
  const aside = mkEl('aside');
  const bar = vm.runInContext('mountChatLayoutControls', c)(aside, { proxyBase: '/api/plugins/p/proxy', doc, fetchFn, getFrame: () => frame });
  const [chatsBtn, minisBtn, note] = bar.bar.children;
  const settle = () => new Promise((r) => setImmediate(r));
  return { aside, bar, chatsBtn, minisBtn, note, calls, posted, settle };
}

test('the bar is built into the aside, reads the state once (a GET, no timer) and labels the buttons', async () => {
  const w = world({ get: GOOD(false, true) });
  await w.settle();
  assert.equal(w.aside.children[0], w.bar.bar);
  assert.equal(w.bar.bar.className, 'plugin-sidebar-controls');
  assert.deepEqual(w.calls.map((c) => [c.url, c.opts.method]), [['/api/plugins/p/proxy/api/chat/sidebar-state', 'GET']]);
  assert.equal(w.chatsBtn.textContent, 'Show chats'); assert.equal(w.minisBtn.textContent, 'Hide minis');
});

test('an unreadable state shows the shown labels and a note; it never claims chats are hidden', async () => {
  const w = world({ get: null, getStatus: 503 });
  await w.settle();
  assert.equal(w.chatsBtn.textContent, 'Hide chats');
  assert.match(w.note.textContent, /Could not read the show\/hide setting \(HTTP 503\)/);
});

test('Hide chats posts exactly that flag, updates the labels from the answer and tells the iframe once', async () => {
  const w = world({ post: { status: 200, body: GOOD(false, true) } });
  await w.settle();
  w.chatsBtn.onclick(); await w.settle();
  const post = w.calls.find((c) => c.opts.method === 'POST');
  assert.equal(post.url, '/api/plugins/p/proxy/api/chat/sidebar-state');
  assert.deepEqual(JSON.parse(post.opts.body), { showAllChats: false });
  assert.equal(w.chatsBtn.textContent, 'Show chats'); assert.equal(w.note.textContent, '');
  assert.deepEqual(JSON.parse(JSON.stringify(w.posted)), [[{ type: 'agent-manager-chat-layout' }, '*']]);
  assert.equal(w.chatsBtn.disabled, false);
});

test('Hide minis posts only showMinis; a second tap flips it back', async () => {
  const bodies = [GOOD(true, false), GOOD(true, true)];
  const w = world({ post: () => ({ status: 200, body: bodies.shift() }) });
  await w.settle();
  w.minisBtn.onclick(); await w.settle();
  assert.equal(w.minisBtn.textContent, 'Show minis');
  w.minisBtn.onclick(); await w.settle();
  const posts = w.calls.filter((c) => c.opts.method === 'POST').map((c) => JSON.parse(c.opts.body));
  assert.deepEqual(posts, [{ showMinis: false }, { showMinis: true }]);
});

test('a refused or unanswered change keeps the labels, names the reason, tells the iframe nothing and frees the buttons', async () => {
  for (const post of [{ status: 400, body: { ok: false, reason: 'the layout could not be saved' } }, 'throw']) {
    const w = world({ post });
    await w.settle();
    w.chatsBtn.onclick(); await w.settle();
    assert.equal(w.chatsBtn.textContent, 'Hide chats');
    assert.match(w.note.textContent, /^Not changed: /);
    assert.deepEqual(w.posted, []);
    assert.equal(w.chatsBtn.disabled, false); assert.equal(w.minisBtn.disabled, false);
  }
});

// ---- the wiring in the real sidebar file ----

function panelsWorld(pluginName) {
  const layout = mkEl('div'); const body = mkEl('body'); const fetched = [];
  const document = { getElementById: (id) => (id === 'layout' ? layout : null), createElement: mkEl, body, querySelectorAll: () => [],
    querySelector: (sel) => (sel.startsWith('.plugin-sidebar[') ? layout.children[0] : sel.startsWith('.plugin-sidebar-toggle[') ? body.children[0] : null) };
  const c = vm.createContext({ console, document, window: { matchMedia: () => ({ matches: false }) },
    localStorage: { getItem: () => 'collapsed', setItem() {} },
    fetch: async (u, o) => { fetched.push([String(u), o && o.method]); return { ok: true, status: 200, json: async () => GOOD(true, true) }; },
    fetchJson: async () => ({ plugins: [{ name: pluginName, slotKind: 'persistent-sidebar', active: true, url: 'http://x', sidebarLabel: 'Chat' }] }) });
  vm.runInContext(SRC, c); vm.runInContext(PANELS, c);
  return { c, layout, body, fetched };
}

test('first show of the chat sidebar puts the bar ABOVE the iframe; before the first show there is no bar and no request', async () => {
  const w = panelsWorld('agent-manager-chat-plugin');
  await vm.runInContext('mountPersistentSidebarPlugins()', w.c);
  const aside = w.layout.children[0]; const toggle = w.body.children[0];
  assert.deepEqual(aside.children, []); assert.deepEqual(w.fetched, []);
  toggle.onclick();
  assert.deepEqual(aside.children.map((x) => x.tag + ':' + (x.className || '')), ['div:plugin-sidebar-controls', 'iframe:']);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.fetched, [['/api/plugins/agent-manager-chat-plugin/proxy/api/chat/sidebar-state', 'GET']]);
});

test('Send to chat opening the sidebar the first time also puts the bar above the iframe', async () => {
  const w = panelsWorld('agent-manager-chat-plugin');
  await vm.runInContext('mountPersistentSidebarPlugins()', w.c);
  await vm.runInContext("sendTextToChat('hello')", w.c);
  const aside = w.layout.children[0];
  assert.deepEqual(aside.children.map((x) => x.tag), ['div', 'iframe']);
  assert.equal(aside.children[0].className, 'plugin-sidebar-controls');
});

test('another persistent-sidebar plugin gets no bar', async () => {
  const w = panelsWorld('some-other-plugin');
  await vm.runInContext('mountPersistentSidebarPlugins()', w.c);
  w.body.children[0].onclick();
  assert.deepEqual(w.layout.children[0].children.map((x) => x.tag), ['iframe']);
  assert.deepEqual(w.fetched, []);
});

test('the page loads the controls script and the bar styles keep 44 px buttons on touch screens', () => {
  assert.ok(HTML.includes('<script src="/static/js/chat-layout-controls.js"></script>'));
  assert.match(HTML, /@media \(pointer: coarse\) \{ \.plugin-sidebar-controls button \{ min-height: 44px; \} \}/);
  assert.ok(HTML.indexOf('chat-layout-controls.js') < HTML.indexOf('sidebar-and-claude-panels.js'));
});
