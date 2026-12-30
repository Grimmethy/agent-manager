'use strict';

// buildStrandedSourcesHtml / refreshStrandedSources (stranded-sources-banner.js), loaded into a bare vm context. Run: node --test python/dashboard/static/js/stranded-sources-banner.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(extra = {}) {
  const ctx = vm.createContext({ ...extra });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'stranded-sources-banner.js'), 'utf8'), ctx, { filename: 'stranded-sources-banner.js' });
  return ctx;
}
const build = (body) => { const ctx = load(); ctx.body = body; return vm.runInContext('buildStrandedSourcesHtml(body)', ctx); };

const SORT = { kind: 'stalled', source: 'brain_dump_sort', count: 554, oldestAgeH: 933.1, lastAttemptAgeH: 25.9, watched: true, projects: ['agent-manager'], lanes: ['worker-3090', 'worker-rx580'] };
const OTHER = { kind: 'stalled', source: 'arch_import', count: 85, oldestAgeH: 930, lastAttemptAgeH: 50.4, watched: false, projects: ['x'], lanes: ['worker-3090'] };
const NOLANE = { kind: 'no-lane', source: 'gpu_job', count: 2, oldestAgeH: 3, lastAttemptAgeH: null, watched: false, projects: ['y'], lanes: [] };

test('nothing to show: empty, missing or only unwatched stalled rows give no banner', () => {
  assert.equal(build({ rows: [] }), '');
  assert.equal(build(null), '');
  assert.equal(build({ rows: [OTHER] }), '');
});

test('a watched stalled source is shown with its count, oldest wait, last attempt and the lanes that could take it', () => {
  const html = build({ rows: [SORT, OTHER] });
  assert.match(html, /Queued work nobody is working/);
  assert.match(html, /data-stranded-source="brain_dump_sort" data-stranded-kind="stalled"/);
  assert.match(html, /554 waiting, oldest 39d/);
  assert.match(html, /last draft attempt 26h ago; lanes that could take it: worker-3090, worker-rx580/);
  assert.match(html, /1 other task source is stalled too \(not watched\)/);
  assert.doesNotMatch(html, /arch_import/);
});

test('a no-lane source is always shown, watched or not', () => {
  const html = build({ rows: [NOLANE] });
  assert.match(html, /data-stranded-kind="no-lane"/);
  assert.match(html, /no running lane takes this source/);
});

test('source names are escaped', () => {
  assert.doesNotMatch(build({ rows: [{ ...NOLANE, source: '<x>' }] }), /<x>/);
});

test('refresh fills the slot, and a failed fetch keeps the last answer', async () => {
  const slot = { innerHTML: '' };
  const doc = { getElementById: (id) => (id === 'stranded-sources-slot' ? slot : null) };
  let reply = { ok: true, json: async () => ({ rows: [SORT] }) };
  const ctx = load({ fetch: async () => reply });
  ctx.doc = doc;
  await vm.runInContext('refreshStrandedSources(doc)', ctx);
  assert.match(slot.innerHTML, /brain_dump_sort/);
  assert.match(vm.runInContext('getStrandedSourcesSlotHtml()', ctx), /^<div id="stranded-sources-slot">.*brain_dump_sort/s);
  reply = { ok: false, json: async () => ({}) };
  await vm.runInContext('refreshStrandedSources(doc)', ctx);
  assert.match(vm.runInContext('getStrandedSourcesSlotHtml()', ctx), /brain_dump_sort/);
});
