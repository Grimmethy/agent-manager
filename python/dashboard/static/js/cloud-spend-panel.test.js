'use strict';

// buildCloudSpendHtml / renderCloudSpendSection (cloud-spend-panel.js): counts only -- calls and tokens, no price or cap. A plain global <script> holding only
// declarations, so it loads into a bare vm context (same approach as workers-tab-assignable.test.js).
// Run: node --test python/dashboard/static/js/cloud-spend-panel.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load() {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'cloud-spend-panel.js'), 'utf8'), ctx, { filename: 'cloud-spend-panel.js' });
  return ctx;
}
const build = (meter) => vm.runInContext(`buildCloudSpendHtml(${JSON.stringify(meter)})`, load());
const section = (meter) => vm.runInContext(`renderCloudSpendSection(${JSON.stringify(meter)})`, load());

const period = (over = {}) => ({ calls: 12, inputTokens: 1234567, outputTokens: 89000, costUsd: 3.456, unpriced: false, ...over });
const live = (over = {}) => ({
  cloudLane: true, available: true, laneId: 'worker-cloud', provider: 'anthropic-api', model: 'claude-haiku-5-5',
  monthToDate: period(), today: period({ calls: 2, inputTokens: 500, outputTokens: 40, costUsd: 0.1 }),
  cap: { usd: null, mode: 'warn', exceeded: false }, ...over,
});

test('counts only: shows calls and tokens for month to date and today, no price', () => {
  const html = build(live());
  assert.match(html, /Cloud spend/);
  assert.match(html, /Month to date<\/strong> 12 calls · 1,234,567 in \/ 89,000 out tokens/);
  assert.match(html, /Today<\/strong> 2 calls · 500 in \/ 40 out tokens/);
  assert.match(html, /anthropic-api · claude-haiku-5-5/);
  assert.doesNotMatch(html, /CLOUD_PRICE|unpriced|\bcap\b|No monthly cap|price file/i);
  assert.doesNotMatch(html, /\$/);
});

test('old-style meter payload (with cost and cap fields): still shows counts only, ignores price and cap', () => {
  const html = build(live({
    monthToDate: { calls: 12, inputTokens: 1234567, outputTokens: 89000, costUsd: 10.5, unpriced: false },
    today: { calls: 2, inputTokens: 500, outputTokens: 40, costUsd: 2.3 },
    cap: { usd: 100, mode: 'warn', exceeded: true },
  }));
  assert.match(html, /Month to date<\/strong> 12 calls · 1,234,567 in \/ 89,000 out tokens/);
  assert.match(html, /Today<\/strong> 2 calls · 500 in \/ 40 out tokens/);
  assert.doesNotMatch(html, /CLOUD_PRICE|unpriced|\bcap\b|No monthly cap|cap exceeded|price file/i);
  assert.doesNotMatch(html, /\$/);
  assert.doesNotMatch(html, /Cap \$/);
});

test('new-style meter payload (no cost or cap fields): shows counts only', () => {
  const html = build({
    cloudLane: true, available: true, provider: 'anthropic-api', model: 'claude-haiku-5-5',
    monthToDate: { calls: 5, inputTokens: 1000, outputTokens: 100 },
    today: { calls: 1, inputTokens: 200, outputTokens: 20 },
  });
  assert.match(html, /Month to date<\/strong> 5 calls · 1,000 in \/ 100 out tokens/);
  assert.match(html, /Today<\/strong> 1 calls · 200 in \/ 20 out tokens/);
  assert.doesNotMatch(html, /CLOUD_PRICE|unpriced|\bcap\b|No monthly cap|price file/i);
  assert.doesNotMatch(html, /\$/);
});

test('gateway down: a plain not-reachable note, with the reason escaped', () => {
  const html = build({ cloudLane: true, available: false, laneId: 'worker-cloud', error: '<script>alert(1)</script> refused' });
  assert.match(html, /Cloud gateway not reachable/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; refused/);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /Month to date/);
  assert.doesNotMatch(html, /CLOUD_PRICE|unpriced|\bcap\b|No monthly cap/);
});

test('no cloud lane (or no meter at all): nothing is rendered, from both entry points', () => {
  for (const m of [{ cloudLane: false, available: false }, null, undefined, {}]) {
    assert.equal(build(m), '');
    assert.equal(section(m), '');
  }
});

test('renderCloudSpendSection renders the panel when a cloud lane exists', () => {
  assert.match(section(live()), /id="cloud-spend-panel"/);
  assert.match(section({ cloudLane: true, available: false }), /Cloud gateway not reachable/);
});

test('missing numbers never print NaN or undefined', () => {
  const html = build({ cloudLane: true, available: true, monthToDate: {}, today: null, cap: null });
  assert.doesNotMatch(html, /NaN|undefined|null/);
  assert.match(html, /0 calls · 0 in \/ 0 out tokens/);
});

test('switched off with the gateway stopped: a plain note, no error wording, and the reason is not shown', () => {
  const html = build({ cloudLane: true, available: false, switchedOff: true, laneId: 'worker-cloud', error: '[Errno 111] Connection refused' });
  assert.match(html, /id="cloud-spend-panel"/);
  assert.match(html, /Cloud spend/);
  assert.match(html, /Cloud lane switched off -- no spend is being recorded\. Turn the cloud worker back on and start the cloud-providers plugin to see spend\./);
  assert.doesNotMatch(html, /not reachable/);
  assert.doesNotMatch(html, /Errno/);
  assert.equal(section({ cloudLane: true, available: false, switchedOff: true }), build({ cloudLane: true, available: false, switchedOff: true }));
});

test('not switched off with the gateway down keeps the old not-reachable note, and an available meter wins over switchedOff', () => {
  assert.match(build({ cloudLane: true, available: false, error: 'refused' }), /Cloud gateway not reachable \(refused\)\./);
  assert.match(build({ cloudLane: true, available: false, switchedOff: false, error: 'refused' }), /not reachable/);
  const live = { cloudLane: true, available: true, switchedOff: true, provider: 'p', model: 'm', monthToDate: { calls: 1 }, today: {}, cap: {} };
  assert.doesNotMatch(build(live), /switched off/);
  assert.match(build(live), /Month to date/);
  assert.equal(build({ cloudLane: false, available: false, switchedOff: true }), '');
});
