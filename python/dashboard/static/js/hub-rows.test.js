'use strict';

// Tests for hub-rows.js (search and per-row Retire on the Hub Tasks tab). Stand-in document and fetch: nothing is sent anywhere.
// Run: node --test python/dashboard/static/js/hub-rows.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
Object.assign(global, require('./hub-retire.js'));   // the browser loads hub-retire.js as a global script
const h = require('./hub-rows.js');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const row = (over) => ({ id: 'hub-b', project: 'inventory-plugin', hubLabel: 'HUB0028', title: 'Old <plan>', subTaskCount: 3, ...over });
const view = (over) => ({ query: '', draft: null, openKey: null, reason: '', error: '', busy: false, ...over });

function fakeFetch(status, payload) {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, opts }); return { status, json: async () => payload }; };
  return { fn, calls };
}

// A document that holds only the elements a test names, plus the lists querySelectorAll answers.
function fakeDoc(ids, lists = {}) {
  return { getElementById: (id) => ids[id] || null, querySelectorAll: (sel) => lists[sel] || [] };
}

function deps(fetchFn) {
  const log = { rerender: 0, search: 0, toasts: [] };
  return { log, fetch: fetchFn, rerender: () => { log.rerender += 1; }, search: () => { log.search += 1; }, toast: (m, k) => log.toasts.push([m, k]) };
}

test('the initial project comes from the URL, else active', () => {
  assert.equal(h.hubInitialProject('?project=all'), 'all');
  assert.equal(h.hubInitialProject('?project=inventory-plugin'), 'inventory-plugin');
  assert.equal(h.hubInitialProject(''), 'active');
});

test('the search text is sent encoded, and nothing is sent for an empty search', () => {
  assert.equal(h.hubSearchQuery('HUB0028 & more'), '&q=HUB0028%20%26%20more');
  assert.equal(h.hubSearchQuery(''), '');
});

test('a half typed search survives a re-render and Clear shows only for an applied search', () => {
  const typing = h.hubSearchHtml(view({ draft: 'inven' }), esc);
  assert.match(typing, /value="inven"/);
  assert.doesNotMatch(typing, /hub-search-clear/);
  const applied = h.hubSearchHtml(view({ query: 'x"y' }), esc);
  assert.match(applied, /value="x&quot;y"/);
  assert.match(applied, /hub-search-clear/);
});

test('a closed row shows its label, project and a Retire button keyed by project and id', () => {
  const html = h.hubRowRetireHtml(row(), view(), esc);
  assert.match(html, /HUB0028/);
  assert.match(html, /inventory-plugin/);
  assert.match(html, /class="secondary hub-row-retire" data-key="inventory-plugin\|hub-b"/);
  assert.doesNotMatch(html, /hub-retire-reason/);
});

test('the label is not repeated when the title already starts with it', () => {
  const html = h.hubRowRetireHtml(row({ title: 'HUB0028 · Old plan' }), view(), esc);
  assert.doesNotMatch(html, /HUB0028/);
});

test('only the row of the same project and id is open, with the typed reason and the refusal text escaped', () => {
  const open = view({ openKey: 'inventory-plugin|hub-b', reason: 'dup "one"', error: 'c1 is <in flight>' });
  const html = h.hubRowRetireHtml(row(), open, esc);
  assert.match(html, /id="hub-retire-reason"[^>]*value="dup &quot;one&quot;"/);
  assert.match(html, /c1 is &lt;in flight>/);
  assert.match(html, /3 listed/);
  assert.doesNotMatch(h.hubRowRetireHtml(row({ project: 'other' }), open, esc), /hub-retire-reason/);
});

test('the retire names the row project in the body, so the other project queue is the one retired', async () => {
  const f = fakeFetch(200, {});
  assert.deepEqual(await h.hubRowRetire(row({ id: 'a b' }), '  dup  ', f.fn), { close: true });
  assert.equal(f.calls[0].url, '/api/hub/a%20b/retire');
  assert.equal(f.calls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(f.calls[0].opts.body), { reason: 'dup', project: 'inventory-plugin' });
});

test('an empty reason sends nothing', async () => {
  const f = fakeFetch(200, {});
  const out = await h.hubRowRetire(row(), '   ', f.fn);
  assert.equal(out.close, false);
  assert.match(out.message, /reason is required/);
  assert.equal(f.calls.length, 0);
});

test('a refusal and a network error both keep the form open with a message', async () => {
  const refused = await h.hubRowRetire(row(), 'r', fakeFetch(409, { description: 'c1 is in flight (review/)' }).fn);
  assert.deepEqual(refused, { close: false, message: 'c1 is in flight (review/)' });
  const down = await h.hubRowRetire(row(), 'r', async () => { throw new Error('offline'); });
  assert.deepEqual(down, { close: false, message: 'Retire failed: offline' });
});

test('submitting the search applies the trimmed text, and Clear empties it', () => {
  const form = {};
  const input = { value: '  inventory  ' };
  const clear = {};
  const v = view();
  const d = deps();
  h.wireHubRows(fakeDoc({ 'hub-search-form': form, 'hub-search-input': input, 'hub-search-clear': clear }), [], v, d);
  input.oninput();
  assert.equal(v.draft, '  inventory  ');
  let prevented = false;
  form.onsubmit({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(v.query, 'inventory');
  assert.equal(v.draft, null);
  clear.onclick();
  assert.equal(v.query, '');
  assert.equal(d.log.search, 2);
});

test('tapping Retire opens that row only, and taps in the controls do not reach the row', () => {
  const btn = { dataset: { key: 'inventory-plugin|hub-b' } };
  const box = {};
  const v = view({ reason: 'left over', error: 'old' });
  const d = deps();
  h.wireHubRows(fakeDoc({}, { '.hub-row-controls': [box], '.hub-row-retire': [btn] }), [row()], v, d);
  let stopped = 0;
  const e = { stopPropagation: () => { stopped += 1; } };
  box.onclick(e);
  btn.onclick(e);
  assert.equal(stopped, 2);
  assert.equal(v.openKey, 'inventory-plugin|hub-b');
  assert.equal(v.reason, '');
  assert.equal(v.error, '');
  assert.equal(d.log.rerender, 1);
});

async function confirmWith(status, payload, over) {
  const yes = {};
  const v = view({ openKey: 'inventory-plugin|hub-b', reason: 'dup', ...over });
  const f = fakeFetch(status, payload);
  const d = deps(f.fn);
  h.wireHubRows(fakeDoc({ 'hub-retire-yes': yes }), [row({ project: 'other' }), row()], v, d);
  await yes.onclick();
  return { v, f, d };
}

test('Confirm retires the open row and closes the form', async () => {
  const { v, f, d } = await confirmWith(200, {});
  assert.equal(f.calls.length, 1);
  assert.equal(JSON.parse(f.calls[0].opts.body).project, 'inventory-plugin');
  assert.equal(v.openKey, null);
  assert.equal(v.busy, false);
  assert.deepEqual(d.log.toasts, [["Retired 'hub-b'.", 'info']]);
  assert.equal(d.log.rerender, 2);
});

test('Confirm keeps the form open and shows the server refusal', async () => {
  const { v } = await confirmWith(409, { description: 'not retired, nothing changed: c1 is in flight (review/)' });
  assert.equal(v.openKey, 'inventory-plugin|hub-b');
  assert.equal(v.busy, false);
  assert.match(v.error, /c1 is in flight/);
  assert.equal(v.reason, 'dup');
});

test('a second tap while the first is in flight sends nothing', async () => {
  const { f } = await confirmWith(200, {}, { busy: true });
  assert.equal(f.calls.length, 0);
});

test('a refusal that arrives after the form was cancelled is still said', async () => {
  const yes = {};
  const v = view({ openKey: 'inventory-plugin|hub-b', reason: 'dup' });
  const d = deps(async () => { v.openKey = null; return { status: 409, json: async () => ({ description: 'busy child' }) }; });
  h.wireHubRows(fakeDoc({ 'hub-retire-yes': yes }), [row()], v, d);
  await yes.onclick();
  assert.deepEqual(d.log.toasts, [["Could not retire 'hub-b': busy child", 'error']]);
});

test('focus and cursor in the reason box come back after a re-render', () => {
  const snap = h.hubFocusSnapshot({ activeElement: { id: 'hub-retire-reason', selectionStart: 2, selectionEnd: 3 } });
  const seen = [];
  h.hubRestoreFocus(fakeDoc({ 'hub-retire-reason': { focus: () => seen.push('focus'), setSelectionRange: (a, b) => seen.push([a, b]) } }), snap);
  assert.deepEqual(seen, ['focus', [2, 3]]);
  assert.equal(h.hubFocusSnapshot({ activeElement: { id: 'something-else' } }), null);
});

// --- the Hub Tasks tab itself (queue-tab.js renderQueueTab), loaded the way the browser loads it ---------------------------------------------

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function hubsTab({ search = '', answer, state = 'coordinating' }) {
  const urls = [];
  const toasts = [];
  const main = { innerHTML: '', querySelectorAll: () => [] };
  const page = {
    console, URLSearchParams,
    window: { location: { search, hash: '' } }, localStorage: { getItem: () => null },
    document: { activeElement: null, getElementById: (id) => (id === 'main' ? main : null), querySelectorAll: () => [] },
    DESIGN_DECISION_REASONS: [], QUEUE_PAGE_SIZE: 10, queueLoadedCount: {}, queueHasMore: {}, queueLoadInFlight: false, queueSourceFilter: {},
    activeTab: state, renderStaleCheck: () => () => false, safeSourceNames: async () => [], openDetail: () => {},
    escapeAttr: esc, escapeHtml: esc, escapeHtmlBright: esc, showToast: (m) => toasts.push(m),
    fetchJson: async (url) => { urls.push(url); return answer(url); },
  };
  vm.createContext(page);
  for (const f of ['hub-retire.js', 'queue-filter.js', 'hub-rows.js', 'queue-tab.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), page);
  return { page, urls, toasts, main, render: () => page.renderQueueTab(state) };
}

const hubItem = { id: 'hub-b', title: 'HUB0028 · Old plan', hubLabel: 'HUB0028', project: 'inventory-plugin', subTaskCount: 2 };
const listed = (items) => () => ({ items, total: items.length, projects: ['agent-manager', 'inventory-plugin'], unreadable: [] });

test('the Hub Tasks tab asks for the project in the URL and draws the search box and a Retire button on each hub', async () => {
  const tab = hubsTab({ search: '?project=all', answer: listed([hubItem]) });
  await tab.render();
  assert.match(tab.urls[0], /\/api\/queue\/coordinating\?limit=10&offset=0&project=all&sort=priority$/);
  assert.match(tab.main.innerHTML, /id="hub-search-input"/);
  assert.match(tab.main.innerHTML, /hub-row-retire" data-key="inventory-plugin\|hub-b"/);
});

test('an applied search is sent with the list request and an empty result says what did not match', async () => {
  const tab = hubsTab({ answer: listed([]) });
  tab.page.hubView.query = 'HUB9 x';
  await tab.render();
  assert.match(tab.urls[0], /&project=active&q=HUB9%20x/);
  assert.match(tab.main.innerHTML, /No hubs match "HUB9 x"/);
  assert.match(tab.main.innerHTML, /id="hub-search-input"/);
});

test('unreadable hub records are named on the page', async () => {
  const tab = hubsTab({ answer: () => ({ items: [], total: 0, unreadable: [{ id: 'broken', project: 'beta' }] }) });
  await tab.render();
  assert.match(tab.main.innerHTML, /Could not read 1 hub record\(s\): broken \(beta\)/);
});

test('an unknown project in the URL falls back to the active project and says so', async () => {
  const tab = hubsTab({ search: '?project=gone', answer: (url) => { if (url.includes('project=gone')) throw new Error(url + ' -> 400'); return listed([hubItem])(); } });
  await tab.render();
  assert.equal(tab.urls.length, 2);
  assert.match(tab.urls[1], /project=active/);
  assert.match(tab.toasts[0], /Unknown project 'gone'/);
  assert.match(tab.main.innerHTML, /hub-row-retire/);
});

test('any other failure of the list request is not swallowed', async () => {
  const tab = hubsTab({ search: '?project=all', answer: () => { throw new Error('timed out after 8s'); } });
  await assert.rejects(tab.render(), /timed out/);
  assert.equal(tab.urls.length, 1);
});

test('other queue tabs get no search box, no search text and no Retire button', async () => {
  const tab = hubsTab({ state: 'pending', search: '?project=all', answer: listed([{ id: 'p1', title: 't', project: 'x' }]) });
  tab.page.hubView.query = 'left over';
  await tab.render();
  assert.match(tab.urls[0], /offset=0&project=active$/);
  assert.doesNotMatch(tab.main.innerHTML, /hub-search|hub-row/);
});
