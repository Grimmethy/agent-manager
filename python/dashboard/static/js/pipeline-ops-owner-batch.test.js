'use strict';

// The owner batch on the dead-end register card (pipeline-ops-owner-batch.js, drawn inside pipeline-ops-workers-panel.js).
// Run: node --test python/dashboard/static/js/pipeline-ops-owner-batch.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');

function context(extra = {}) {
  const ctx = vm.createContext({ ...extra });
  vm.runInContext(read('pipeline-ops-workers-panel.js'), ctx);
  vm.runInContext(read('pipeline-ops-owner-batch.js'), ctx);
  return ctx;
}

const batch = (over = {}) => ({
  state: 'ok',
  writtenAt: '2027-01-15T07:00:00.000Z',
  writtenAgeS: 3600,
  total: 1008,
  new: 3,
  older: 0,
  olderThanDays: null,
  failedCalls: 12,
  groups: [
    { cause: 'infra', background: 'A machine fault stopped the task.', count: 1000, new: 3, old: 0 },
    { cause: 'gate', background: 'A check stopped the build.', count: 8, new: 0, old: 0 },
  ],
  ...over,
});

function card(ctx, ownerBatch) {
  const worker = { configured: true, name: 'deadend', mode: 'on', switch: { disabled: false }, trigger: null, today: {}, recent: [], ownerBatch };
  return vm.runInContext(`renderPipelineOpsWorkersSection(${JSON.stringify({ workers: { deadend: worker } })})`, ctx);
}

const aCase = (over = {}) => ({
  key: 'agent-manager/a-task',
  kind: 'blocked',
  title: 'A title',
  question: 'Which one?',
  batchedAt: '2027-01-15T07:00:00.000Z',
  old: false,
  new: true,
  ran: [{ tool: 'stalled worker', said: 'held' }],
  ...over,
});

test('the card shows the totals, the failed calls and each cause with its background, closed', () => {
  const html = card(context(), batch());
  assert.match(html, /Owner batch: 1,008 cases every tool has given up on/);
  assert.match(html, /3 new · no age limit is set, so none are marked old/);
  assert.match(html, /Failed tool calls: 12 open cases/);
  assert.match(html, /▸ infra: 1,000 \(3 new\)/);
  assert.match(html, /A check stopped the build\./);
  assert.match(html, /event\.stopPropagation\(\)/);
  assert.doesNotMatch(html, /Page 1|undefined|NaN|<table/);
});

test('with an age limit the old counts are shown', () => {
  const groups = [{ cause: 'gate', background: 'b', count: 8, new: 0, old: 5 }];
  const html = card(context(), batch({ olderThanDays: 3, older: 5, groups }));
  assert.match(html, /5 old \(more than 3 days\)/);
  assert.match(html, /▸ gate: 8 \(0 new, 5 old\)/);
});

test('a missing and a damaged file say so, and an unread failed count is named', () => {
  const missing = card(context(), { state: 'missing', lastGoodAt: null });
  assert.match(missing, />no owner batch<\/span> There is no owner batch file\./);
  const damaged = card(context(), { state: 'unreadable', lastGoodAt: '2027-01-15T06:00:00Z' });
  assert.match(damaged, /The owner batch file cannot be read\./);
  assert.match(damaged, /Last good read: 2027-01-15T06:00:00Z/);
  assert.match(card(context(), batch({ failedCalls: null })), /Failed tool calls: not recorded\./);
});

test('case text is escaped on an open page', () => {
  const ctx = context();
  const bad = '<img src=x onerror=1>';
  const data = {
    state: 'ok',
    writtenAt: '2027-01-15T07:00:00.000Z',
    page: 1,
    pages: 2,
    count: 21,
    cases: [aCase({ title: bad, question: bad, key: bad, kind: bad, ran: [{ tool: bad, said: bad }] })],
  };
  vm.runInContext(`poOwnerBatchOpen[${JSON.stringify(bad)}] = { page: 1, data: ${JSON.stringify(data)}, error: null };`, ctx);
  const html = card(ctx, batch({ groups: [{ cause: bad, background: bad, count: 21, new: 0, old: 0 }] }));
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /Page 1 of 2 \(21 cases\)/);
  assert.match(html, /data-page="2"[^>]*>Next ›/);
  assert.doesNotMatch(html, /Previous|has changed/);
});

test('a page loaded before the list changed says so', () => {
  const ctx = context();
  const data = { state: 'ok', writtenAt: 'earlier', page: 2, pages: 2, count: 21, cases: [aCase({ new: false, old: true })] };
  vm.runInContext(`poOwnerBatchOpen.infra = { page: 2, data: ${JSON.stringify(data)}, error: null };`, ctx);
  const html = card(ctx, batch());
  assert.match(html, /The list has changed since this page was loaded\./);
  assert.match(html, />old<\/span>/);
  assert.match(html, /‹ Previous/);
  assert.doesNotMatch(html, /Next ›/);
});

function fakeDom(ctx) {
  const buttons = { '[data-po-batch-cause]': [], '[data-po-batch-page]': [] };
  const block = {
    html: '',
    set outerHTML(v) { this.html = v; },
    querySelectorAll: (sel) => buttons[sel],
  };
  const root = {
    querySelectorAll: (sel) => (sel === '.po-owner-batch' ? [block] : []),
    querySelector: () => block,
  };
  return { buttons, block, root, ctx };
}

test('tapping a cause fetches its first page without reaching the card, and a second tap closes it', async () => {
  const asked = [];
  const data = { state: 'ok', writtenAt: '2027-01-15T07:00:00.000Z', page: 1, pages: 1, count: 1, cases: [aCase()] };
  const ctx = context({ fetch: async (url) => { asked.push(url); return { ok: true, json: async () => data }; } });
  card(ctx, batch());
  const dom = fakeDom(ctx);
  const button = { dataset: { poBatchCause: 'infra' } };
  dom.buttons['[data-po-batch-cause]'].push(button);
  ctx.root = dom.root;
  vm.runInContext('wirePipelineOpsWorkerExpand(root, () => {})', ctx);
  let stopped = 0;
  button.onclick({ stopPropagation: () => { stopped += 1; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, 1);
  assert.deepEqual(asked, ['/api/pipeline-ops-workers/deadend/batch?cause=infra&page=1']);
  assert.match(dom.block.html, /A title/);
  button.onclick({ stopPropagation: () => {} });
  assert.doesNotMatch(dom.block.html, /A title/);
  assert.equal(asked.length, 1);
});

test('a page that cannot be fetched says so and offers another try', async () => {
  const ctx = context({ fetch: async () => ({ ok: false, status: 500 }) });
  card(ctx, batch());
  const dom = fakeDom(ctx);
  const button = { dataset: { poBatchPage: 'infra', page: '3' } };
  dom.buttons['[data-po-batch-page]'].push(button);
  ctx.root = dom.root;
  vm.runInContext('wirePoOwnerBatch(root)', ctx);
  button.onclick({ stopPropagation: () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(dom.block.html, />not loaded<\/span> HTTP 500/);
  assert.match(dom.block.html, /data-page="3"[^>]*>Try again/);
});

test('the dashboard page loads the batch script after the panel', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'index.html'), 'utf8');
  const panel = page.indexOf('/static/js/pipeline-ops-workers-panel.js');
  assert.ok(panel > 0 && page.indexOf('/static/js/pipeline-ops-owner-batch.js') > panel);
});
