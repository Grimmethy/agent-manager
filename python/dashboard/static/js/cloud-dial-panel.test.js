'use strict';

// cloud-dial-panel.js pure builders: a plain global <script> holding only declarations (its DOM functions are not called here), so it loads into a
// bare vm context (same approach as cloud-spend-panel.test.js).
// Run: node --test python/dashboard/static/js/cloud-dial-panel.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load() {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'cloud-dial-panel.js'), 'utf8'), ctx, { filename: 'cloud-dial-panel.js' });
  return ctx;
}
const call = (expr) => vm.runInContext(expr, load());
const lines = (d) => JSON.parse(JSON.stringify(call(`cloudDialMonitorLines(${JSON.stringify(d)})`)));
const body = (action, input, d) => JSON.parse(JSON.stringify(call(`cloudDialBody(${JSON.stringify(action)}, ${JSON.stringify(input)}, ${JSON.stringify(d)})`)));
const sig = (d) => call(`cloudDialSignature(${JSON.stringify(d)})`);

const dial = (over = {}) => ({
  available: true, requested: 3, mode: 'manual', lanes: [],
  counts: { active: 3, idle: 1, dialOff: 0, switchedOff: 2, heldForRam: 0, limited: 0, stale: 0 },
  rates: { callsPerHour: 1234, tokensPerHour: 5678901 }, unavailable: [], limit: null, ...over,
});

test('dial unset reads "dial off (all enabled agents run)"', () => {
  assert.equal(lines(dial({ requested: null }))[0], 'dial off (all enabled agents run)');
});

test('requested above running reads like "requested 200, running 60, held for RAM 140"', () => {
  const d = dial({ requested: 200, counts: { active: 60, idle: 0, switchedOff: 0, heldForRam: 140, limited: 0 } });
  assert.equal(lines(d)[0], 'requested 200, running 60, held for RAM 140');
});

test('no RAM hold: the first line names only requested and running', () => {
  assert.equal(lines(dial())[0], 'requested 3, running 3');
});

test('the monitor lists running, idle, held for RAM, switched off and rate-limited', () => {
  const d = dial({ counts: { active: 4, idle: 2, switchedOff: 5, heldForRam: 1, limited: 3 } });
  assert.equal(lines(d)[1], 'running 4 · idle 2 · held for RAM 1 · switched off 5 · rate-limited 3');
});

test('calls and tokens per hour, comma-grouped; a dash while the rates are null', () => {
  assert.equal(lines(dial())[2], '1,234 calls/hour · 5,678,901 tokens/hour');
  assert.equal(lines(dial({ rates: { callsPerHour: null, tokensPerHour: null } }))[2], '– calls/hour · – tokens/hour');
});

test('a limit shows "limited until HH:MM"; no limit shows no such line', () => {
  const at = new Date(2026, 11, 7, 14, 5, 0).toISOString();
  assert.equal(lines(dial({ limit: { until: at } })).at(-1), 'limited until 14:05');
  assert.equal(lines(dial({ limit: at })).at(-1), 'limited until 14:05');
  assert.ok(!lines(dial()).some((l) => l.startsWith('limited until')));
});

test('an unavailable dial says so, with the error', () => {
  assert.deepEqual(lines({ available: false, error: 'node failed' }), ['Cloud dial unavailable (node failed)']);
  assert.deepEqual(lines(null), ['Cloud dial unavailable']);
});

test('Set sends the whole number, with no upper bound', () => {
  assert.deepEqual(body('set', '3', dial()), { count: 3 });
  assert.deepEqual(body('set', '5000', dial()), { count: 5000 });
  assert.deepEqual(body('set', '0', dial()), { count: 0 });
});

test('Set with an empty input unsets the dial (count null)', () => {
  assert.deepEqual(body('set', '', dial()), { count: null });
});

test('Set refuses a negative or fractional number without posting', () => {
  assert.ok(body('set', '-1', dial()).error);
  assert.ok(body('set', '2.5', dial()).error);
  assert.ok(body('set', 'abc', dial()).error);
});

test('minus and plus move the input number by one; minus stops at 0; an empty input starts from the current request', () => {
  assert.deepEqual(body('plus', '7', dial()), { count: 8 });
  assert.deepEqual(body('minus', '7', dial()), { count: 6 });
  assert.deepEqual(body('minus', '0', dial()), { count: 0 });
  assert.deepEqual(body('plus', '', dial({ requested: 10 })), { count: 11 });
  assert.deepEqual(body('plus', '', dial({ requested: null })), { count: 1 });
});

test('the toggle flips manual and auto', () => {
  assert.deepEqual(body('mode', '', dial({ mode: 'manual' })), { mode: 'auto' });
  assert.deepEqual(body('mode', '', dial({ mode: 'auto' })), { mode: 'manual' });
});

test('auto mode has a hint line saying the token-burn manager moves the number', () => {
  assert.match(call(`cloudDialHint('auto')`), /token-burn manager moves the number/);
  assert.doesNotMatch(call(`cloudDialHint('manual')`), /token-burn/);
});

test('the signature changes only when a shown value changes (no redraw when nothing changed)', () => {
  assert.equal(sig(dial()), sig(dial()));
  assert.notEqual(sig(dial()), sig(dial({ requested: 4 })));
  assert.notEqual(sig(dial()), sig(dial({ mode: 'auto' })));
  assert.notEqual(sig(dial()), sig(dial({ rates: { callsPerHour: 1, tokensPerHour: 2 } })));
  assert.notEqual(sig(dial()), sig(dial({ counts: { active: 9 } })));
});

test('the input is never written while it has focus', () => {
  const ctx = load();
  vm.runInContext('var input = {}; var other = {};', ctx);
  assert.equal(vm.runInContext('cloudDialMayWriteInput(input, input)', ctx), false);
  assert.equal(vm.runInContext('cloudDialMayWriteInput(other, input)', ctx), true);
  assert.equal(vm.runInContext('cloudDialMayWriteInput(null, input)', ctx), true);
});

test('the shell has the input, minus, plus, Set and the mode toggle, and escapes nothing user-supplied', () => {
  const html = call('buildCloudDialShellHtml()');
  for (const part of ['id="cloud-dial-input"', 'data-cloud-dial="minus"', 'data-cloud-dial="plus"', 'data-cloud-dial="set"', 'data-cloud-dial="mode"', 'Cloud agents']) assert.ok(html.includes(part), part);
  assert.match(call(`buildCloudDialMonitorHtml(${JSON.stringify({ available: false, error: '<b>x</b>' })})`), /&lt;b&gt;x&lt;\/b&gt;/);
});

// renderCloudEstimateLine (FF-5/5b): the one-line API-equivalent estimate from GET /api/cloud-cost.

const block = (usd) => ({ usd, inputTokens: 1000, outputTokens: 100, unpricedModels: [] });

test('full figures: the exact estimate line with per-hour, today and this-month values', () => {
  const html = call(`renderCloudEstimateLine(${JSON.stringify({ perHour: 0.5, today: block(1.2), monthToDate: block(30.4), prices: {}, pricesError: null, note: 'x', unavailable: [] })})`);
  assert.match(html, /API-equivalent estimate: \$0\.50 per hour, \$1\.20 today, \$30\.40 this month \(not billed\)/);
});

test('all figures null: dashes in place of every value', () => {
  const html = call(`renderCloudEstimateLine(${JSON.stringify({ perHour: null, today: block(null), monthToDate: block(null) })})`);
  assert.match(html, /API-equivalent estimate: — per hour, — today, — this month \(not billed\)/);
  assert.doesNotMatch(html, /\$/);
});

test('payload missing entirely: dashes, never NaN or undefined', () => {
  for (const cost of [undefined, null, {}]) {
    const html = call(`renderCloudEstimateLine(${JSON.stringify(cost)})`);
    assert.match(html, /API-equivalent estimate: — per hour, — today, — this month \(not billed\)/);
    assert.doesNotMatch(html, /NaN|undefined|null/);
  }
});

test('partly known: a number where it is known, a dash where it is not', () => {
  const html = call(`renderCloudEstimateLine(${JSON.stringify({ perHour: 0.25, today: block(null), monthToDate: block(4) })})`);
  assert.match(html, /\$0\.25 per hour, — today, \$4\.00 this month/);
});

test('no price or cap text, even when the payload carries prices and a price-file error', () => {
  const html = call(`renderCloudEstimateLine(${JSON.stringify({ perHour: 1, today: block(1), monthToDate: block(2), prices: { 'claude-haiku-5-5': { inPerMTok: 1, outPerMTok: 5 } }, pricesError: 'price file missing: x', note: 'cap none' })})`);
  assert.doesNotMatch(html, /CLOUD_PRICE|unpriced|\bcap\b|No monthly cap|price file/i);
});
