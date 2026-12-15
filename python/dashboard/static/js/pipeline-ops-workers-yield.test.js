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

// The investigation lines (payload.investigation): the switch beside the badge and the per-model counts, one column.
const withInv = (investigation) => section({ yield: { configured: true, name: 'yield', mode: 'on', switch: { disabled: false }, trigger: null, today: {}, recent: [], report: ok(), investigation } });

test('a dry run shows the dry-run switch and says it takes no action, with the counts of each model', () => {
  const html = withInv({ state: 'ok', mode: 'dry-run', models: [{ model: 'ornith:35b', closedAlone: 0, failed: 1 }, { model: 'big-model', closedAlone: 3, failed: 2 }] });
  assert.match(html, /<strong>Investigation<\/strong> <span class="badge warn">dry-run<\/span> takes no action: it only records what it would escalate/);
  assert.match(html, /ornith:35b: 0 closed alone, 1 failed/);
  assert.match(html, /big-model: 3 closed alone, 2 failed/);
  assert.match(html, /<span class="badge ok" title="Live[^>]*>live<\/span>/, 'the worker badge is still the ledger mode');
});

test('on and off, a mode that was not recorded, a missing state and an unreadable one', () => {
  assert.match(withInv({ state: 'ok', mode: 'on', models: [] }), /badge ok">on<\/span> is acting/);
  assert.match(withInv({ state: 'ok', mode: 'off', models: [] }), /badge warn">off<\/span> is switched off/);
  const unknown = withInv({ state: 'ok', mode: null, models: [] });
  assert.match(unknown, /mode not recorded/);
  assert.doesNotMatch(unknown, /takes no action|is acting/);
  assert.doesNotMatch(withInv({ state: 'missing' }), /po-worker-investigation/);
  assert.match(withInv({ state: 'unreadable' }), /investigation unreadable/);
});

test('model names are escaped, and a card without the field shows no investigation block', () => {
  assert.doesNotMatch(withInv({ state: 'ok', mode: 'on', models: [{ model: '<img src=x>', closedAlone: 1, failed: 0 }] }), /<img/);
  assert.doesNotMatch(card(ok()), /po-worker-investigation/);
});
