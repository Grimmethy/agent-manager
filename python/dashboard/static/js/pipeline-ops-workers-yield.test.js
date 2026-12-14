'use strict';

// The first-pass report card (worker `yield`) of pipeline-ops-workers-panel.js. Run: node --test python/dashboard/static/js/pipeline-ops-workers-yield.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, 'pipeline-ops-workers-panel.js'), 'utf8');
function section(workers) {
  const ctx = vm.createContext({});
  vm.runInContext(source, ctx);
  return vm.runInContext(`renderPipelineOpsWorkersSection(${JSON.stringify({ workers })})`, ctx);
}
const card = (report) => section({ yield: { configured: true, name: 'yield', mode: 'on', switch: { disabled: false }, trigger: null, today: {}, recent: [], report } });
const ok = (over = {}) => ({ state: 'ok', ageS: 60, pass: 12, decided: 30, pending: 2, topCauses: [{ cause: 'review REJECT', count: 9 }, { cause: 'grounding gate', count: 2 }], causeCount: 2, wouldPass: 3, unreadable: 4, ...over });

test('the card shows the rate, the top causes, the would-pass and unreadable counts, without opening it', () => {
  const html = card(ok());
  assert.match(html, /🎯 first-pass report/);
  assert.match(html, /First pass 40% \(12 of 30 code builds, 2 pending\)/);
  assert.match(html, /9 × review REJECT/);
  assert.ok(html.indexOf('9 × review REJECT') < html.indexOf('2 × grounding gate'));
  assert.match(html, /3 stopped records would pass now · 4 unreadable records/);
  assert.doesNotMatch(html, /stale|more causes/);
});

test('a stale report says so and keeps the figures', () => {
  const html = card(ok({ state: 'stale', ageS: 90000 }));
  assert.match(html, />stale<\/span> report written 25h 0m ago/);
  assert.match(html, /First pass 40%/);
});

test('a missing and an unreadable report are named, with no figures', () => {
  assert.match(card({ state: 'missing' }), />no report<\/span>/);
  assert.match(card({ state: 'unreadable' }), />report unreadable<\/span>/);
  assert.doesNotMatch(card({ state: 'missing' }) + card({ state: 'unreadable' }), /First pass \d|records would pass now ·|undefined|NaN/);
});

test('nothing decided, no causes, and causes beyond the shown ones', () => {
  const none = card(ok({ pass: 0, decided: 0, topCauses: [], causeCount: 0 }));
  assert.match(none, /First pass no result yet \(0 code builds decided, 2 pending\)/);
  assert.match(none, /No first-try failures\./);
  assert.match(card(ok({ causeCount: 7 })), /\+5 more causes/);
});

test('cause text is escaped, and other workers get no report block', () => {
  assert.doesNotMatch(card(ok({ topCauses: [{ cause: '<img src=x>', count: 1 }] })), /<img/);
  assert.doesNotMatch(section({ scout: { configured: true, name: 'scout' } }), /po-worker-report/);
});
