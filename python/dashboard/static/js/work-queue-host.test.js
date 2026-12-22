'use strict';

// Tests for work-queue-host.js, the dashboard's adapter for the work-queue module: the real module scripts, stand-in fetch and document.
// Run: node --test python/dashboard/static/js/work-queue-host.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ADAPTER_CALLS } = require('./work-queue/list-view.js');
const h = require('./work-queue-host.js');

function fakeFetch(answers) {
  const calls = [];
  const fn = async (url, options) => {
    calls.push({ url, options });
    const answer = answers.shift() || { status: 500, body: null };
    return { ok: answer.status < 300, status: answer.status, json: async () => { if (answer.body === null) throw new Error('not json'); return answer.body; } };
  };
  return { fn, calls };
}

function adapterFor(answers, extra) {
  const f = fakeFetch(answers);
  const log = { errors: [], notes: [], tasks: [], features: [] };
  const adapter = h.createWorkQueueAdapter(Object.assign({
    fetch: f.fn,
    openTask: (id) => log.tasks.push(id),
    openFeature: (slug) => log.features.push(slug),
    onNote: (n) => log.notes.push(n),
    onError: (m) => log.errors.push(m),
  }, extra));
  return { adapter, calls: f.calls, log };
}

test('the adapter has every function the module asks for', () => {
  const { adapter } = adapterFor([]);
  for (const name of ADAPTER_CALLS) assert.equal(typeof adapter[name], 'function', name);
  assert.deepEqual(adapter.rowActions({ kind: 'fix', state: 'blocked' }), [], 'no way to act, no buttons');
});

test('a page asks the data route by page number and severity', async () => {
  const counts = { all: 120, red: 1, orange: 0, yellow: 0, muted: 0 };
  const { adapter, calls, log } = adapterFor([
    { status: 200, body: { rows: [{ id: 'a' }], counts, note: { noRecord: 1 } } },
    { status: 200, body: { rows: [], counts } },
    { status: 200, body: { counts } },
  ]);
  assert.deepEqual(await adapter.fetchPage(null, 0, 50), { rows: [{ id: 'a' }], counts });
  await adapter.fetchPage('red', 100, 50);
  assert.deepEqual(await adapter.fetchCounts(), counts);
  assert.deepEqual(calls.map((c) => c.url), [
    '/api/work-queue?page=1&pageSize=50',
    '/api/work-queue?page=3&pageSize=50&severity=red',
    '/api/work-queue/counts',
  ]);
  assert.deepEqual(log.notes, [{ noRecord: 1 }, null]);
  await assert.rejects(adapter.fetchPage(null, 7, 50), /not the start of a page/);
  assert.equal(calls.length, 3);
});

test('the page\'s view goes with every request, and the filter counts and the total come back to the page', async () => {
  const got = { filters: [], totals: [] };
  let view = { filter: 'needs-clarification', q: 'a & b', project: 'active' };
  const body = { rows: [], totalCount: 0, counts: { all: 0 }, filterCounts: { all: 3 } };
  const { adapter, calls } = adapterFor([{ status: 200, body }, { status: 200, body }, { status: 200, body }, { status: 200, body }],
    { view: () => view, onFilterCounts: (c) => got.filters.push(c), onTotal: (n) => got.totals.push(n) });
  await adapter.fetchPage(null, 0, 50);
  await adapter.fetchPage('red', 0, 50);
  await adapter.fetchCounts();
  view = { filter: null, q: '', project: 'all' };
  await adapter.fetchPage(null, 0, 50);
  assert.deepEqual(calls.map((c) => c.url), [
    '/api/work-queue?page=1&pageSize=50&filter=needs-clarification&q=a%20%26%20b&project=active',
    '/api/work-queue?page=1&pageSize=50&severity=red&filter=needs-clarification&q=a%20%26%20b&project=active',
    '/api/work-queue/counts?filter=needs-clarification&q=a%20%26%20b&project=active',
    '/api/work-queue?page=1&pageSize=50',
  ]);
  assert.equal(got.filters.length, 4);
  assert.deepEqual(got.totals, [0, 0], 'a severity view is not the filter\'s own total');
});

test('a task row has the buttons its old queue tab had', async () => {
  const did = [];
  const { adapter } = adapterFor([], { act: (kind, row) => did.push([kind, row.id]) });
  const labels = (row) => adapter.rowActions(row).map((b) => b.label);
  assert.deepEqual(labels({ kind: 'task', state: 'blocked' }), ['Archive', 'Requeue']);
  assert.deepEqual(labels({ kind: 'fix', state: 'done' }), ['Archive', 'Requeue']);
  assert.deepEqual(labels({ kind: 'task', state: 'needs-clarification' }), ['Requeue', 'Mark done', 'Reject', 'Discuss']);
  assert.deepEqual(labels({ kind: 'task', state: 'needs-clarification', adhocShaped: true }), ['Mark done', 'Reject', 'Discuss']);
  assert.deepEqual(labels({ kind: 'task', state: 'blocked', adhocShaped: true }), ['Archive', 'Requeue']);
  for (const state of ['pending', 'drafting', 'review', 'approved', 'adhoc', 'coordinating', 'awaiting-confirm', null]) assert.deepEqual(labels({ kind: 'task', state }), []);
  assert.deepEqual(labels({ kind: 'feature', state: 'blocked' }), []);
  adapter.rowActions({ kind: 'task', state: 'needs-clarification', id: 'x' }).forEach((b) => b.run({ id: 'x' }));
  assert.deepEqual(did, [['requeue', 'x'], ['done', 'x'], ['reject', 'x'], ['discuss', 'x']]);
});

test('a row with a status says it after its name; a row without one is unchanged', async () => {
  const { adapter } = adapterFor([{ status: 200, body: { rows: [{ id: 'a', name: 'A fix', status: 'review' }, { id: 'b', name: 'B', status: null }], counts: {} } }]);
  assert.deepEqual((await adapter.fetchPage(null, 0, 50)).rows.map((r) => r.name), ['A fix · review', 'B']);
});

test('a failed request is an error with the server\'s message', async () => {
  const { adapter, log } = adapterFor([{ status: 500, body: { error: 'the work-queue order file is missing' } }, { status: 502, body: null }, { status: 200, body: null }, { status: 401, body: { description: 'Bad token' } }]);
  await assert.rejects(adapter.fetchCounts(), /order file is missing/);
  await assert.rejects(adapter.fetchPage(null, 0, 50), /answered 502/);
  await assert.rejects(adapter.fetchCounts(), /answered 200/);
  await assert.rejects(adapter.fetchCounts(), /Bad token/);
  assert.equal(log.errors.length, 4);
});

test('a drag saves the whole ranking with only the moved features changing places', async () => {
  const { adapter, calls } = adapterFor([{ status: 200, body: { ok: true, order: ['a', 'b', 'c', 'd', 'e'] } }, { status: 200, body: { ok: true } }]);
  await adapter.reorderFeatures(['d', 'a']);
  assert.equal(calls[0].url, '/api/work-queue/feature-order');
  assert.equal(calls[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].options.body), { order: ['d', 'b', 'c', 'a', 'e'] });
});

test('a drag of a feature Feature Forge has not placed saves nothing and says so', async () => {
  const { adapter, calls, log } = adapterFor([{ status: 200, body: { order: ['a'] } }]);
  await assert.rejects(adapter.reorderFeatures(['new-one', 'a']), /new-one has no place/);
  assert.equal(calls.length, 1);
  assert.equal(log.errors.length, 1);
});

test('a refused save is an error', async () => {
  const { adapter } = adapterFor([{ status: 200, body: { order: ['a', 'b'] } }, { status: 502, body: { error: 'Feature Forge cannot be reached' } }]);
  await assert.rejects(adapter.reorderFeatures(['b', 'a']), /cannot be reached/);
});

test('a row opens its feature or its task', () => {
  const { adapter, log } = adapterFor([]);
  adapter.openRow({ kind: 'feature', id: 'alpha' });
  adapter.openRow({ kind: 'fix', id: 'fix-1' });
  adapter.openRow({ kind: 'task', id: 't-1' });
  assert.deepEqual(log.features, ['alpha']);
  assert.deepEqual(log.tasks, ['fix-1', 't-1']);
});

test('mounting draws the list in a shadow root with the module stylesheet, and drags are found inside it', async () => {
  const made = [];
  const listeners = {};
  function element(tag) {
    const el = { tag, children: [], textContent: '', innerHTML: '', appendChild(c) { this.children.push(c); return c; }, addEventListener(n, fn) { listeners[n] = fn; } };
    el.attachShadow = (o) => { el.shadow = Object.assign(element('#shadow'), { mode: o.mode, elementFromPoint: () => null }); return el.shadow; };
    made.push(el);
    return el;
  }
  const container = element('div');
  container.ownerDocument = { createElement: element };
  globalThis.ListView = require('./work-queue/list-view.js');
  const { adapter } = adapterFor([{ status: 200, body: { counts: { all: 0 } } }, { status: 200, body: { rows: [], counts: { all: 0 } } }]);
  const view = h.mountWorkQueue(container, adapter);
  delete globalThis.ListView;
  const frame = container.children[0];
  const [link, style, root, head] = frame.shadow.children;
  assert.equal(frame.shadow.mode, 'open');
  assert.equal(link.href, '/static/js/work-queue/list-view.css');
  assert.match(style.textContent, /:host/);
  assert.equal(root.ownerDocument, frame.shadow);
  adapter.drawWaitingHead({ first: 'held-1', count: 2 });
  assert.match(head.textContent, /data-id="held-1"/);
  await view.render();
  assert.match(root.innerHTML, /No rows in this view/);
});

test('the page loads the stylesheet file and the module scripts before the adapter', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');
  const order = ['work-queue/row-model', 'work-queue/list-renderer', 'work-queue/list-paging', 'work-queue/queue-filter', 'work-queue/list-view', 'work-queue-host']
    .map((n) => html.indexOf(`<script src="/static/js/${n}.js"></script>`));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), String(order));
  assert.ok(fs.existsSync(path.join(__dirname, 'work-queue', 'list-view.css')));
  assert.equal(fs.readFileSync(path.join(__dirname, 'work-queue', 'VERSION'), 'utf8').trim(), '0.2.0');
});

test('every row, a feature too, has a pin button; a pinned row says its number first and its note last', async () => {
  const asked = [];
  const { adapter } = adapterFor([{ status: 200, body: { rows: [{ id: 'a', name: 'A fix', status: 'review', pinned: 3, pinNote: 'soon' }, { id: 'b', name: 'B', pinned: 1, pinNote: '' }], counts: {} } }], { act: () => {}, pin: (row) => asked.push(row.id) });
  assert.deepEqual(adapter.rowActions({ kind: 'feature', state: 'blocked' }).map((b) => b.label), ['Pin']);
  assert.deepEqual(adapter.rowActions({ kind: 'task', state: 'blocked', pinned: 2 }).map((b) => b.label), ['Archive', 'Requeue', 'Change pin']);
  adapter.rowActions({ kind: 'feature' })[0].run({ id: 'alpha' });
  assert.deepEqual(asked, ['alpha']);
  assert.deepEqual((await adapter.fetchPage(null, 0, 50)).rows.map((r) => r.name), ['PINNED #3 · A fix · review · note: soon', 'PINNED #1 · B']);
});

test('the waiting group gets its heading above the first waiting row, and loses it when nothing waits', async () => {
  const counts = { all: 1, red: 0, orange: 0, yellow: 0, muted: 0 };
  const { adapter } = adapterFor([
    { status: 200, body: { rows: [], counts, waiting: { first: 'held-1', count: 3 } } },
    { status: 200, body: { rows: [], counts } },
  ]);
  const drawn = [];
  adapter.drawWaitingHead = (w) => drawn.push(h.waitingCss(w));
  await adapter.fetchPage(null, 0, 50);
  await adapter.fetchPage(null, 0, 50);
  assert.match(drawn[0], /^\.row\[data-id="held-1"\]::before\{content:"Waiting on a question, a merge, sub-tasks or a block \(3\)\. No numbers\."/);
  assert.equal(drawn[1], '');
  assert.equal(h.waitingCss({ first: 'x"]{}', count: 1 }), '');
});
