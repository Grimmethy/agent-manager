'use strict';

// Run: node --test python/dashboard/static/js/nc-row-summary.test.js
// The needs-clarification rows of the Queue tab show the question and the option count; the list loads 50 rows and has a visible Load more button.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const QueueView = require('./queue-view.js');

test('ncRowSummary: the first 120 characters of the question on one line, cut at a word, and the option count', () => {
  assert.deepEqual(QueueView.ncRowSummary({ reason: 'design-decision', openQuestions: 'Which\n  repo   owns it?', options: [{}, {}] }), { question: 'Which repo owns it?', options: 2 });
  const long = QueueView.ncRowSummary({ openQuestions: ('word ').repeat(60) });
  assert.ok(long.question.endsWith('...') && long.question.length <= 124, long.question.length);
  assert.ok(!/\s\.\.\.$/.test(long.question));
  assert.deepEqual(QueueView.ncRowSummary({ reason: 'ambiguous' }), { question: '', options: 0 });
  assert.deepEqual(QueueView.ncRowSummary(null), { question: '', options: 0 });
  assert.deepEqual(QueueView.ncRowSummary({ openQuestions: 42, options: 'x' }), { question: '', options: 0 });
});

function tab({ state, items, total }) {
  const buttons = []; const urls = [];
  const main = { innerHTML: '', querySelectorAll: (sel) => (sel === '.queue-load-more' && /queue-load-more/.test(main.innerHTML) ? (buttons.length ? buttons : buttons.push({}) && buttons) : []) };
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const page = {
    console, URLSearchParams, QueueView,
    window: { location: { search: '', hash: '' } }, localStorage: { getItem: () => null },
    document: { activeElement: null, getElementById: (id) => (id === 'main' ? main : null), querySelectorAll: () => [] },
    DESIGN_DECISION_REASONS: [], QUEUE_PAGE_SIZE: 50, queueLoadedCount: {}, queueHasMore: {}, queueLoadInFlight: false, queueSourceFilter: {},
    activeTab: state, renderStaleCheck: () => () => false, safeSourceNames: async () => [], openDetail: () => {},
    escapeAttr: esc, escapeHtml: esc, escapeHtmlBright: esc, showToast: () => {},
    fetchJson: async (u) => { urls.push(u); return { items, total, projects: ['x'], unreadable: [] }; },
  };
  vm.createContext(page);
  for (const f of ['hub-retire.js', 'queue-filter.js', 'hub-rows.js', 'queue-tab.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), page);
  return { page, main, urls, buttons, render: () => page.renderQueueTab(state) };
}

test('a needs-clarification row shows the question and "N options" next to its reason; a row without either shows only the reason', async () => {
  const t = tab({ state: 'needs-clarification', total: 2, items: [
    { id: 'a', title: 'A', project: 'x', needsClarification: { reason: 'design-decision', openQuestions: 'Which repo <owns> it?', options: [{}, {}, {}] } },
    { id: 'b', title: 'B', project: 'x', needsClarification: { reason: 'ambiguous' } },
  ] });
  await t.render();
  assert.match(t.main.innerHTML, /nc-row-question[^>]*>Which repo &lt;owns> it\? <span class="chip">3 options<\/span>/);
  assert.equal((t.main.innerHTML.match(/nc-row-question/g) || []).length, 1);
  // On a phone the Detail column is off screen: the question is its own row under the task row (pinned to the left edge), the Detail cell keeps only the reason.
  const html = t.main.innerHTML;
  const first = html.indexOf('<tr class="clickable needs-clarification-row"');
  const own = html.indexOf('nc-question-row', first);
  const nextRow = html.indexOf('<tr class="clickable needs-clarification-row"', first + 10);
  assert.ok(own > first && own < nextRow, 'the question row sits right under its task row');
  assert.doesNotMatch(html.slice(first, own), /nc-row-question/);
  assert.match(html.slice(own, nextRow), /position:sticky;left:0;max-width:calc\(100vw - 48px\)/);
  assert.doesNotMatch(t.main.innerHTML, /queue-load-more/);
});

test('other queue tabs show no question line', async () => {
  const t = tab({ state: 'blocked', total: 1, items: [{ id: 'a', title: 'A', project: 'x', blockedReason: 'because' }] });
  await t.render();
  assert.doesNotMatch(t.main.innerHTML, /nc-row-question/);
});

test('a list with more rows than loaded shows a visible Load more button, and the page size of the page is 50', async () => {
  const t = tab({ state: 'pending', total: 120, items: [{ id: 'a', title: 'A', project: 'x' }] });
  await t.render();
  assert.match(t.main.innerHTML, /<button class="queue-load-more"[^>]*>Load more<\/button>/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8'), /const QUEUE_PAGE_SIZE = 50;/);
});

test('pressing Load more asks for the next 50 rows', async () => {
  const t = tab({ state: 'pending', total: 120, items: [{ id: 'a', title: 'A', project: 'x' }] });
  await t.render();
  assert.match(t.urls[0], /limit=50&offset=0/);
  t.buttons[0].onclick();
  await new Promise((r) => setImmediate(r));
  assert.equal(t.page.queueLoadedCount.pending, 100);
  assert.match(t.urls[1], /limit=100&offset=0/);
});
