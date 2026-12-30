'use strict';

// The dead-end register card (worker `deadend`) of pipeline-ops-workers-panel.js. Run: node --test python/dashboard/static/js/pipeline-ops-workers-deadend.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = ['pipeline-ops-workers-panel.js', 'pipeline-ops-owner-batch.js']
  .map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
function section(workers) {
  const ctx = vm.createContext({});
  vm.runInContext(source, ctx);
  return vm.runInContext(`renderPipelineOpsWorkersSection(${JSON.stringify({ workers })})`, ctx);
}
const card = (register) => section({ deadend: { configured: true, name: 'deadend', mode: 'on', switch: { disabled: false }, trigger: null, today: {}, recent: [], register } });
const ok = (over = {}, cardOver = {}) => ({
  state: 'ok', ageS: 125, counts: { projectsSkipped: 0, unreadableRecords: 0 }, ledgers: [{ tool: 'merger', state: 'ok', why: null }],
  card: { total: 2521, byCause: [{ cause: 'gate', count: 580 }, { cause: 'infra', count: 230 }], byResponder: [{ responder: 'no responder', count: 390 }], oldest: { ageS: 9662271, cause: 'design-question' }, ...cardOver },
  ...over,
});

test('the card shows the total, the oldest age, each cause and each responder without opening it', () => {
  const html = card(ok());
  assert.match(html, /🪦 dead-end register/);
  assert.match(html, /2,521 open cases/);
  assert.match(html, /Oldest: 111d 19h \(design-question\)/);
  assert.match(html, /register written 2m ago/);
  assert.match(html, /By cause:<\/div><div[^>]*>580 × gate<\/div><div[^>]*>230 × infra/);
  assert.match(html, /By responder:<\/div><div[^>]*>390 × no responder/);
  assert.doesNotMatch(html, /stale|incomplete|unreadable|ledger |<table|undefined|NaN/);
});

test('a stale register says so and keeps the figures', () => {
  const html = card(ok({ state: 'stale' }));
  assert.match(html, />stale<\/span>/);
  assert.match(html, /2,521 open cases/);
});

test('a missing and an unreadable register say no data yet, with the last good read', () => {
  const missing = card({ state: 'missing', lastGoodAt: '2027-01-15T07:50:00Z' });
  assert.match(missing, />no data yet<\/span> There is no register file\./);
  assert.match(missing, /Last good read: 2027-01-15T07:50:00Z/);
  const bad = card({ state: 'unreadable', lastGoodAt: null });
  assert.match(bad, />no data yet<\/span> The register file cannot be read\./);
  assert.match(bad, /No good read since the dashboard started\./);
  assert.doesNotMatch(missing + bad, /open cases|undefined|NaN/);
});

test('skipped projects, unreadable records and a ledger that cannot be read are warned about', () => {
  const html = card(ok({ counts: { projectsSkipped: 3, unreadableRecords: 2 }, ledgers: [{ tool: 'merger', state: 'unreadable', why: 'EACCES' }] }));
  assert.match(html, /projects skipped: 3/);
  assert.match(html, /records that cannot be read: 2/);
  assert.match(html, />ledger unreadable<\/span> merger: EACCES/);
});

test('an empty register has no oldest line and no lists', () => {
  const html = card(ok({}, { total: 0, byCause: [], byResponder: [], oldest: null }));
  assert.match(html, /0 open cases/);
  assert.doesNotMatch(html, /Oldest|By cause|By responder/);
});

test('register text is escaped, and other workers get no register block', () => {
  assert.doesNotMatch(card(ok({}, { byCause: [{ cause: '<img src=x>', count: 1 }] })), /<img/);
  assert.doesNotMatch(section({ scout: { configured: true, name: 'scout' } }), /po-worker-register/);
});

const deadend = (ownerBatch) => section({ deadend: { configured: true, name: 'deadend', mode: 'on', switch: { disabled: false }, trigger: null, today: {}, recent: [], register: ok(), ownerBatch } });
const batchOk = {
  state: 'ok', writtenAt: '2027-01-15T07:00:00Z', writtenAgeS: 300, total: 5, new: 2, older: 3, olderThanDays: 14, failedCalls: 12,
  groups: [
    { cause: 'gate', background: 'Gate refused the change <twice>', count: 4, new: 1, old: 3 },
    { cause: 'infra', background: 'Tool timed out', count: 1, new: 1, old: 0 },
  ],
};

test('an ok owner batch shows each cause with background, new and old counts and the failed-call figure', () => {
  const html = deadend(batchOk);
  assert.match(html, /Owner batch: 5 cases every tool has given up on/);
  assert.match(html, /gate: 4 \(1 new, 3 old\)/);
  assert.match(html, /infra: 1 \(1 new, 0 old\)/);
  assert.match(html, /Gate refused the change &lt;twice&gt;/);
  assert.match(html, /Failed tool calls: 12 open cases/);
});

test('a missing owner batch says so and shows the last good read', () => {
  const html = deadend({ state: 'missing', lastGoodAt: '2027-01-15T07:50:00Z' });
  assert.match(html, /There is no owner batch file\./);
  assert.match(html, /Last good read: 2027-01-15T07:50:00Z/);
  assert.doesNotMatch(html, /Owner batch:|undefined|NaN/);
});

test('an unreadable owner batch says it cannot be read, with no good read yet', () => {
  const html = deadend({ state: 'unreadable', lastGoodAt: null });
  assert.match(html, /The owner batch file cannot be read\./);
  assert.match(html, /No good read since the dashboard started\./);
  assert.doesNotMatch(html, /Owner batch:|undefined|NaN/);
});

test('the owner batch is escaped and the By responder rows still render before it', () => {
  const html = deadend(batchOk);
  assert.doesNotMatch(html, /<twice>/);
  assert.match(html, /By responder:<\/div><div[^>]*>390 × no responder/);
  assert.ok(html.indexOf('By responder:') < html.indexOf('Owner batch:'));
});
