'use strict';

// Tests for work-queue-page.js (the dashboard's Work queue page): the real adapter and module scripts, stand-in document and fetch.
// Run: node --test python/dashboard/static/js/work-queue-page.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const host = require('./work-queue-host.js');
const { showWorkQueue, noteText } = require('./work-queue-page.js');
const ns = require('./nav-sections.js');
const live = require('./live-updates.js');

function element(tag) {
  const el = {
    tag, children: [], className: '', attrs: {}, _text: '', innerHTML: '',
    get textContent() { return el._text || el.children.map((c) => c.textContent).join('\n'); },
    set textContent(v) { el._text = v; el.children = []; },
    setAttribute(n, v) { el.attrs[n] = v; },
    appendChild(c) { el.children.push(c); return c; },
    addEventListener() {},
    contains(x) { return el === x || el.children.some((c) => c.contains(x)); },
    attachShadow() { el.shadow = element('#shadow'); el.shadow.elementFromPoint = () => null; return el.shadow; },
  };
  el.ownerDocument = { createElement: element };
  return el;
}

function world(answer) {
  const main = element('main');
  const calls = [];
  const logged = [];
  const deps = {
    document: { createElement: element }, main, host,
    fetch: async (url) => { calls.push(url); const a = answer(url); return { ok: a.status < 300, status: a.status, json: async () => a.body }; },
    openTask() {}, openFeature() {}, log: (m) => logged.push(m),
  };
  const parts = () => {
    const [noteEl, listEl] = main.children[0].children;
    return { noteEl, listEl, root: listEl.children[0] && listEl.children[0].shadow && listEl.children[0].shadow.children[2] };
  };
  return { deps, main, calls, logged, parts };
}

const counts = { all: 2, red: 1, orange: 0, yellow: 0, muted: 0 };
const rows = [
  { id: 'fix-1', kind: 'fix', parent: null, number: '1', depth: 0, severity: 'red', chip: 'BLOCKS #2', name: 'A fix', title: 'A fix', status: 'pending', hasChildren: false },
  { id: 'alpha', kind: 'feature', parent: null, number: '2', depth: 0, severity: null, chip: null, name: 'Alpha', title: 'Alpha', hasChildren: false },
];
const ok = (url) => ({ status: 200, body: url.includes('counts') ? { counts } : { rows, counts, note: { withoutFields: 1, noRecord: 0, unreadable: 0, malformed: 0 } } });

test.beforeEach(() => { globalThis.ListView = require('./work-queue/list-view.js'); });
test.afterEach(() => { delete globalThis.ListView; });

test('the page draws features and fixes with number, title, colour and chip, and says what was shown with less', async () => {
  const w = world(ok);
  await showWorkQueue(w.deps);
  const { noteEl, root } = w.parts();
  assert.match(root.innerHTML, /severity-red[^>]*data-id="fix-1"[\s\S]*>1<\/span>[\s\S]*A fix · pending[\s\S]*BLOCKS #2[\s\S]*data-id="alpha"/);
  assert.equal(noteEl.textContent, '1 without the friction fields (shown plain)');
});

test('opening the page again renders the same list; another tab having drawn over it mounts it anew', async () => {
  const w = world(ok);
  await showWorkQueue(w.deps);
  const first = w.main.children[0];
  await showWorkQueue(w.deps);
  assert.equal(w.main.children.length, 1);
  assert.equal(w.main.children[0], first);
  assert.equal(w.calls.filter((u) => u.startsWith('/api/work-queue?')).length, 2);
  w.main.textContent = '';
  await showWorkQueue(w.deps);
  assert.notEqual(w.main.children[0], first);
});

test('a route error shows the server\'s message with the module\'s Retry and is logged; the next good answer clears it', async () => {
  let broken = true;
  const w = world((url) => (broken ? { status: 500, body: { error: 'the work-queue order file is missing' } } : ok(url)));
  await showWorkQueue(w.deps);
  const { noteEl, root } = w.parts();
  assert.match(noteEl.textContent, /order file is missing/);
  assert.match(root.innerHTML, /Could not load the list\.[\s\S]*Retry/);
  assert.ok(w.logged.some((m) => m.includes('order file is missing')));
  broken = false;
  await showWorkQueue(w.deps);
  assert.doesNotMatch(noteEl.textContent, /missing/);
});

test('a list view that cannot start falls back to a plain list with a note, and logs', async () => {
  delete globalThis.ListView;
  const w = world(() => ({ status: 200, body: { rows, totalCount: 70 } }));
  await showWorkQueue(w.deps);
  const { noteEl, listEl } = w.parts();
  assert.match(noteEl.textContent, /could not start .*Showing a plain list\. First 2 of 70 rows/);
  assert.match(listEl.textContent, /#1 A fix · pending \[BLOCKS #2\]\n#2 Alpha/);
  assert.equal(w.logged.length, 1);
});

test('a fallback whose own request fails says both', async () => {
  delete globalThis.ListView;
  const w = world(() => ({ status: 500, body: { error: 'order file is corrupted' } }));
  await showWorkQueue(w.deps);
  assert.match(w.parts().noteEl.textContent, /plain list.*could not be loaded either: order file is corrupted/);
  assert.equal(w.logged.length, 2);
});

test('the note names each kind of shortfall', () => {
  assert.equal(noteText(null, ''), '');
  assert.equal(noteText({ withoutFields: 0, noRecord: 2, unreadable: 1, malformed: 3 }, 'x failed'),
    'x failed. 2 without a task record or entry. 1 with an unreadable record. 3 unreadable rows in the order file');
});

test('the page is in the Queue group, is drawn by renderMain and redraws on queue events; the old tabs stay', () => {
  const queue = ns.buildNavSections([{ group: 'Job Status', children: [{ key: 'workqueue' }, { key: 'pending' }, { key: 'done' }] }]).find((s) => s.key === 'queue');
  assert.deepEqual(queue.items.map((t) => t.key), ['workqueue', 'pending', 'done']);
  assert.equal(live.planForEvent('counts-changed', 'workqueue', () => false).main, true);
  assert.equal(live.planForEvent('workers-changed', 'workqueue', () => false).main, false);
  const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');
  assert.match(read('branches-joblist-hardware-tabs.js'), /activeTab === 'workqueue'\) await renderWorkQueueTab\(\)/);
  const html = read('../../templates/index.html');
  assert.match(html, /\{ key: 'workqueue', label: '[^']*Work queue'/);
  assert.ok(html.indexOf('js/work-queue-host.js') < html.indexOf('js/work-queue-page.js'));
  assert.match(read('nav-icons.js'), /"workqueue":/);
});
