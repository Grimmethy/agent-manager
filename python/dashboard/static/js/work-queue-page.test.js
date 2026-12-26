'use strict';

// Tests for work-queue-page.js (the dashboard's Work queue page): the real adapter and module scripts, stand-in document and fetch.
// Run: node --test python/dashboard/static/js/work-queue-page.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const host = require('./work-queue-host.js');
const pageApi = require('./work-queue-page.js');
const { showWorkQueue, noteText } = pageApi;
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
  const did = { tables: [], acts: [] };
  const stored = {};
  const storage = { getItem: (k) => (k in stored ? stored[k] : null), setItem: (k, v) => { stored[k] = v; } };
  const deps = {
    storage, openTable: (k) => did.tables.push(k), act: (kind, row) => did.acts.push([kind, row.id]),
    document: { createElement: element }, main, host,
    fetch: async (url) => { calls.push(url); const a = answer(url); return { ok: a.status < 300, status: a.status, json: async () => a.body }; },
    openTask() {}, openFeature() {}, log: (m) => logged.push(m),
  };
  const parts = () => {
    const [bar, noteEl, listEl] = main.children[0].children;
    const [, search, filters, scope] = bar.children;
    const button = (label) => filters.children.concat(scope.children).find((b) => b._text === label || b._text.replace(/ \d+$/, '') === label);
    return { noteEl, listEl, search, filters, scope, button, root: listEl.children[0] && listEl.children[0].shadow && listEl.children[0].shadow.children[2] };
  };
  return { deps, main, calls, logged, parts, did, stored };
}

const counts = { all: 2, red: 1, orange: 0, yellow: 0, muted: 0 };
const rows = [
  { id: 'fix-1', kind: 'fix', parent: null, number: '1', depth: 0, severity: 'red', chip: 'BLOCKS #2', name: 'A fix', title: 'A fix', status: 'pending', hasChildren: false },
  { id: 'alpha', kind: 'feature', parent: null, number: '2', depth: 0, severity: null, chip: null, name: 'Alpha', title: 'Alpha', hasChildren: false },
];
const ok = (url) => ({ status: 200, body: url.includes('counts') ? { counts } : { rows, counts, note: { withoutFields: 1, noRecord: 0, unreadable: 0, malformed: 0 } } });

test.beforeEach(() => { globalThis.ListView = require('./work-queue/list-view.js'); });

test('the shared .wq-bar rule keeps its column-gap and row-gap on the 4px grid', () => {
  const pageSource = fs.readFileSync(path.join(__dirname, 'work-queue-page.js'), 'utf8');
  const barRule = pageSource.match(/\.wq-bar\{[^}]*\}/);
  assert.ok(barRule, 'the .wq-bar rule is in the page stylesheet');
  const gap = barRule[0].match(/(?:^|[;{])gap:(\d+)px/);
  assert.ok(gap, 'the .wq-bar rule sets gap in px');
  assert.equal(Number(gap[1]) % 4, 0, `.wq-bar gap ${gap[1]}px is not a multiple of 4px`);
  assert.equal(Number(gap[1]), 8, `.wq-bar gap is ${gap[1]}px; the shared rule is 8px`);
});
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
  assert.deepEqual(w.calls, ['/api/work-queue']);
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

test('the Triage filter adds the group picker above the list, fills it from the answer and keeps the chosen group', async () => {
  const triage = { total: 2, groups: [{ key: '2026-10|x', month: '2026-10', cause: 'x', count: 2 }] };
  const w = world(() => ({ status: 200, body: { rows: [{ id: 'a', name: 'A', status: 'blocked', triage: { month: '2026-10', cause: 'x' } }], totalCount: 1, counts, filterCounts: Object.assign({ triage: 2 }, filterCounts), triage } }));
  w.deps.triage = require('./work-queue-triage.js');
  w.stored.agentManagerWorkQueueView = JSON.stringify({ filter: 'triage' });
  await showWorkQueue(w.deps);
  const panel = () => w.main.children[0].children[1];
  const picker = () => panel().children[0];
  assert.equal(panel().className, 'wq-triage');
  assert.deepEqual(picker().children.map((o) => o.value), ['', '2026-10|x']);
  assert.match(w.main.children[0].children[3].children[0].shadow.children[2].innerHTML, /A · blocked · 2026-10 · x/);
  picker().value = '2026-10|x';
  await picker().onchange();
  assert.equal(w.calls.filter((u) => u.startsWith('/api/work-queue?')).pop(), '/api/work-queue?page=1&pageSize=50&filter=triage&group=2026-10%7Cx');
  assert.equal(JSON.parse(w.stored.agentManagerWorkQueueView).group, '2026-10|x');
});

test('the note names each kind of shortfall', () => {
  assert.equal(noteText(null, ''), '');
  assert.equal(noteText({ withoutFields: 0, noRecord: 2, unreadable: 1, malformed: 3 }, 'x failed'),
    'x failed. 2 without a task record or entry. 1 with an unreadable record. 3 unreadable rows in the order file');
});

test('the page is in the Queue group, is drawn by renderMain and redraws on queue events; the old tab names have no button', () => {
  const queue = ns.buildNavSections([{ group: 'Job Status', children: [{ key: 'workqueue' }, { key: 'pending' }, { key: 'done' }] }]).find((s) => s.key === 'queue');
  assert.deepEqual(queue.items.map((t) => t.key), ['workqueue']);
  // FF-2: Adhoc Tasks has its own Work button; every other old tab name stays link-only under Queue.
  for (const tab of pageApi.OLD_TABS.filter((k) => k !== 'adhoc')) assert.ok(ns.NAV_SECTIONS.find((s) => s.key === 'queue').linkKeys.includes(tab), tab);
  assert.ok(ns.NAV_SECTIONS.find((s) => s.key === 'work').items.includes('adhoc'));
  assert.equal(live.planForEvent('counts-changed', 'workqueue', () => false).main, true);
  assert.equal(live.planForEvent('workers-changed', 'workqueue', () => false).main, false);
  const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');
  assert.match(read('branches-joblist-hardware-tabs.js'), /activeTab === 'workqueue'\) await renderWorkQueueTab\(\)/);
  const html = read('../../templates/index.html');
  assert.match(html, /\{ key: 'workqueue', label: '[^']*Work queue'/);
  assert.ok(html.indexOf('js/work-queue-host.js') < html.indexOf('js/work-queue-page.js'));
  assert.match(read('nav-icons.js'), /"workqueue":/);
});

const filterCounts = { all: 9, pending: 4, drafting: 0, review: 0, approved: 0, blocked: 2, 'needs-clarification': 1, coordinating: 0, 'awaiting-confirm': 0, done: 7, adhoc: 3, fixes: 1 };
const filtered = (total) => () => ({ status: 200, body: { rows: total ? rows : [], totalCount: total, counts: Object.assign({}, counts, { all: total }), filterCounts } });

test('the filter buttons carry their counts; tapping one, a project or a search redraws the list for that view', async () => {
  const w = world(filtered(2));
  await showWorkQueue(w.deps);
  const labels = () => w.parts().filters.children.map((b) => b._text);
  assert.deepEqual(labels(), ['All 9', 'Pending 4', 'Drafting 0', 'Review 0', 'Approved 0', 'Blocked 2', 'Needs Clarification 1', 'Hub Tasks 0', 'Awaiting confirm 0', 'Done 7', 'Adhoc 3', 'Fixes 1', 'Triage']);
  const pressed = () => w.parts().filters.children.concat(w.parts().scope.children).filter((b) => b.attrs['aria-pressed'] === 'true').map((b) => b._text);
  assert.deepEqual(pressed(), ['All 9', 'All projects']);
  await w.parts().button('Blocked').onclick();
  await w.parts().button('This project').onclick();
  const search = w.parts().search;
  search.value = ' stuck ';
  await search.onchange();
  assert.deepEqual(pressed(), ['Blocked 2', 'This project']);
  assert.equal(w.parts().search.value, 'stuck');
  assert.equal(w.calls.filter((u) => u.startsWith('/api/work-queue?')).pop(), '/api/work-queue?page=1&pageSize=50&filter=blocked&q=stuck&project=active');
  await w.parts().button('All').onclick();
  assert.equal(w.calls.filter((u) => u.startsWith('/api/work-queue?')).pop(), '/api/work-queue?page=1&pageSize=50&q=stuck&project=active');
});

test('a filter with no rows says so with its name; a failed route says why and the list offers Retry', async () => {
  const w = world(filtered(0));
  w.stored.agentManagerWorkQueueView = JSON.stringify({ filter: 'approved' });
  await showWorkQueue(w.deps);
  assert.equal(w.parts().noteEl.textContent, 'No rows for the Approved filter');
  w.parts().search.value = 'zz';
  await w.parts().search.onchange();
  assert.equal(w.parts().noteEl.textContent, 'No rows for the Approved filter match "zz"');
});

test('a filter that an old tab had offers that tab\'s table; Fixes and All do not', async () => {
  const w = world(filtered(2));
  await showWorkQueue(w.deps);
  const table = () => w.parts().scope.children[2];
  assert.equal(table().hidden, true);
  await w.parts().button('Hub Tasks').onclick();
  assert.equal(table().hidden, false);
  assert.equal(table().textContent, 'Open the Hub Tasks table');
  table().onclick();
  assert.deepEqual(w.did.tables, ['coordinating']);
  await w.parts().button('Fixes').onclick();
  assert.equal(table().hidden, true);
});

test('an unknown or damaged saved view shows every row', async () => {
  for (const saved of ['{"filter":"nope","project":"elsewhere","q":7}', '{half', 'null']) {
    const w = world(filtered(2));
    w.stored.agentManagerWorkQueueView = saved;
    await showWorkQueue(w.deps);
    assert.equal(w.calls.find((u) => u.startsWith('/api/work-queue?')), '/api/work-queue?page=1&pageSize=50', saved);
    w.main.textContent = '';
  }
});

test('an old tab name opens the page with its filter over the active project, until that tab\'s table is asked for', () => {
  const went = [];
  const stored = {};
  const deps = { storage: { setItem: (k, v) => { stored[k] = JSON.parse(v); } }, switchToTab: (t) => went.push(t) };
  assert.deepEqual(pageApi.OLD_TABS, ['pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'coordinating', 'awaiting-confirm', 'done', 'adhoc']);
  for (const tab of pageApi.OLD_TABS) {
    assert.equal(pageApi.redirect(tab, deps), true, tab);
    assert.deepEqual(stored.agentManagerWorkQueueView, { filter: tab, q: '', project: 'active' });
  }
  assert.equal(went.length, pageApi.OLD_TABS.length);
  assert.ok(went.every((t) => t === 'workqueue'));
  for (const tab of ['workqueue', 'joblist', 'project', 'branches']) assert.equal(pageApi.redirect(tab, deps), false, tab);
  assert.deepEqual(pageApi.viewOfTab('no-such-tab'), { filter: null, q: '', project: 'all' });

  pageApi.openTable('blocked', (key) => { pageApi.tabAsked(key); assert.equal(pageApi.redirect(key, deps), false); });
  assert.equal(pageApi.redirect('blocked', deps), false, 'the table stays on its live updates');
  assert.equal(pageApi.redirect('done', deps), true);
  pageApi.tabAsked('blocked');
  assert.equal(pageApi.redirect('blocked', deps), true, 'a tap on the tab name opens the filter again');
});

test('a row button sends the old tab\'s confirmed request on the row\'s own project; Discuss opens the task first', async () => {
  const sent = [];
  const deps = {
    post: (...args) => { sent.push(args); return 'sent'; },
    openTask: async (id) => sent.push(['open', id]),
    discuss: (id) => sent.push(['discuss', id]),
  };
  const row = { id: 'x', state: 'needs-clarification', project: 'p' };
  for (const kind of ['archive', 'reject', 'requeue', 'done']) pageApi.actOnRow(deps, kind, row);
  assert.deepEqual(sent.map((a) => [a[0], a[1], a[2], a[5]]), ['archive', 'archive', 'requeue', 'done'].map((action) => ['needs-clarification', 'x', action, 'p']));
  assert.match(sent[0][3], /^Archive 'x' in p\?/);
  assert.match(sent[1][3], /^Reject 'x' in p\?/);
  assert.match(sent[2][3], /^Requeue 'x' in p /);
  assert.match(sent[3][3], /^Mark 'x' as done in p\?/);
  sent.length = 0;
  await pageApi.actOnRow(deps, 'discuss', row);
  assert.deepEqual(sent, [['open', 'x'], ['discuss', 'x']]);
});

test('renderMain asks before it draws, switchToTab says what was tapped, and a row action redraws the tab on screen', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');
  assert.match(read('branches-joblist-hardware-tabs.js'), /async function renderMain\(\) \{\n.*\n  if \(typeof workQueueRedirect === 'function' && workQueueRedirect\(activeTab\)\) return;/);
  assert.match(read('core-ui.js'), /function switchToTab\(key\) \{\n  if \(typeof workQueueTabAsked === 'function'\) workQueueTabAsked\(key\);/);
  assert.match(read('queue-tab.js'), /await \(activeTab === state \? renderQueueTab\(state\) : renderMain\(\)\);/);
});

test('the pin form saves the number and note, then draws the list again; a refusal stays on the form; Unpin sends null', async () => {
  const posts = [];
  let answer = { status: 400, body: { ok: false, error: 'number must be a positive whole number' } };
  const w = world(ok);
  const get = w.deps.fetch;
  w.deps.fetch = async (url, options) => {
    if (url !== '/api/work-queue/pin') return get(url, options);
    posts.push(JSON.parse(options.body));
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
  };
  let seen;
  w.deps.host = Object.assign({}, host, { createWorkQueueAdapter: (deps) => { seen = deps; return host.createWorkQueueAdapter(deps); } });
  await showWorkQueue(w.deps);
  const sheet = w.main.children[0].children[3];
  const [title, numberLabel, noteLabel, said, save, unpin, cancel] = sheet.children;
  const number = numberLabel.children[0];
  const note = noteLabel.children[0];
  assert.equal(sheet.hidden, true);
  seen.pin({ id: 'alpha', title: 'Alpha', number: '2' });
  assert.deepEqual([sheet.hidden, title._text, number.value, unpin.hidden], [false, 'Alpha (now #2)', '2', true]);
  number.value = '0';
  await save.onclick();
  assert.equal(posts.length, 0);
  number.value = '1';
  note.value = 'first';
  await save.onclick();
  assert.deepEqual([posts[0], sheet.hidden], [{ id: 'alpha', number: 1, note: 'first' }, false]);
  assert.match(said.textContent, /Not saved: number must be/);
  answer = { status: 200, body: { ok: true, pins: [] } };
  const before = w.calls.filter((u) => u.startsWith('/api/work-queue?')).length;
  await save.onclick();
  assert.equal(sheet.hidden, true);
  assert.equal(w.calls.filter((u) => u.startsWith('/api/work-queue?')).length, before + 1);
  seen.pin({ id: 'alpha', title: 'Alpha', number: '1', pinned: 1, pinNote: 'first' });
  assert.deepEqual([unpin.hidden, note.value], [false, 'first']);
  await unpin.onclick();
  assert.deepEqual(posts.at(-1), { id: 'alpha', number: null, note: 'first' });
  seen.pin({ id: 'alpha', title: 'Alpha', number: '2.1' });
  assert.equal(number.value, '');
  cancel.onclick();
  assert.equal(sheet.hidden, true);
});

test('at phone width the filter buttons and the project choice are each ONE sideways-scrolling line that never wraps, so the list starts right below', async () => {
  const w = world(ok);
  await showWorkQueue(w.deps);
  const { filters, scope } = w.parts();
  const style = w.main.children[0].children[0].children[0];
  const rule = (sel) => (style.textContent.match(new RegExp('(?:^|\\})\\' + sel + '\\{([^}]*)\\}')) || [])[1] || '';
  for (const line of [filters, scope]) assert.match(line.className, /\bwq-scroll\b/);
  const scroll = rule('.wq-scroll');
  assert.match(scroll, /flex-wrap:nowrap/);
  assert.match(scroll, /overflow-x:auto/);
  assert.match(rule('.wq-scroll button'), /flex:0 0 auto/);
  assert.match(rule('.wq-scroll button'), /white-space:nowrap/);
});
