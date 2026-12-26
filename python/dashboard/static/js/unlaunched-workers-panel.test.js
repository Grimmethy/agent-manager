'use strict';

// buildUnlaunchedHtml / refreshUnlaunchedCard (unlaunched-workers-panel.js): run in a bare vm context with a STUBBED fetch.
// Never calls the live /api/workers/unlaunched route or any real system.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, 'unlaunched-workers-panel.js'), 'utf8');

function loadPanel(fetchStub) {
  const ctx = vm.createContext({ fetch: fetchStub || (async () => { throw new Error('fetch must be stubbed'); }), console });
  vm.runInContext(SRC, ctx, { filename: 'unlaunched-workers-panel.js' });
  return ctx;
}

const ITEM_FEATURE = { plugin: 'agent-manager-pipeline-ops', script: 'bin/feature-rank-trigger.js', state: 'unlaunched', since: '2026-12-21' };
const ITEM_NO_SINCE = { plugin: 'agent-manager-pipeline-ops', script: 'bin/deadend-trigger.js', state: 'unlaunched', since: null };
const ITEM_OFF = { plugin: 'uiforge', script: 'harness/watchdog-trigger.js', state: 'off', since: '2026-12-01', reason: 'paused for the GPU window' };

test('empty array renders the empty state, no count beyond zero', () => {
  const ctx = loadPanel();
  const html = vm.runInContext("buildUnlaunchedHtml({ status: 'ok', items: [] })", ctx);
  assert.match(html, /All built triggers are launched/);
  assert.match(html, />0<\/span>/);
  assert.doesNotMatch(html, /switched off \(/);
});

test('an item with no since date shows "unknown"', () => {
  const ctx = loadPanel();
  const html = vm.runInContext(`buildUnlaunchedHtml({ status: 'ok', items: [${JSON.stringify(ITEM_NO_SINCE)}] })`, ctx);
  assert.match(html, /built not running since unknown/);
  assert.match(html, /agent-manager-pipeline-ops · bin\/deadend-trigger\.js/);
});

test('error state renders "could not check: <error>"', () => {
  const ctx = loadPanel();
  const html = vm.runInContext("buildUnlaunchedHtml({ status: 'error', error: 'HTTP 500' })", ctx);
  assert.match(html, /could not check: HTTP 500/);
  assert.doesNotMatch(html, /All built triggers are launched/);
});

test('a bin/*-trigger.js absent from the launch list appears as an unlaunched row', () => {
  const ctx = loadPanel();
  const html = vm.runInContext(`buildUnlaunchedHtml({ status: 'ok', items: [${JSON.stringify(ITEM_FEATURE)}] })`, ctx);
  assert.match(html, /agent-manager-pipeline-ops · bin\/feature-rank-trigger\.js<\/span>, built not running since 2026-12-21/);
  assert.match(html, />1<\/span>/);
});

test('switched-off items go in a collapsed details section with reason and since', () => {
  const ctx = loadPanel();
  const html = vm.runInContext(`buildUnlaunchedHtml({ status: 'ok', items: [${JSON.stringify(ITEM_OFF)}] })`, ctx);
  assert.match(html, /<details[^>]*><summary>switched off \(1\)<\/summary>/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.match(html, /reason: paused for the GPU window, since 2026-12-01/);
});

test('long script paths wrap: the row style carries overflow-wrap:anywhere and min-width:0', () => {
  const ctx = loadPanel();
  const html = vm.runInContext(`buildUnlaunchedHtml({ status: 'ok', items: [${JSON.stringify(ITEM_FEATURE)}] })`, ctx);
  assert.match(html, /overflow-wrap:anywhere/);
  assert.match(html, /min-width:0/);
});

test('refreshUnlaunchedCard calls the route once via a stubbed fetch and reads items', async () => {
  const calls = [];
  const stub = async (url) => { calls.push(url); return { ok: true, json: async () => ({ items: [ITEM_FEATURE] }) }; };
  const ctx = loadPanel(stub);
  await vm.runInContext('refreshUnlaunchedCard()', ctx);
  assert.deepEqual(calls, ['/api/workers/unlaunched']);
  const state = vm.runInContext('unlaunchedCardState', ctx);
  assert.equal(state.status, 'ok');
  assert.equal(state.items.length, 1);
});

test('refreshUnlaunchedCard turns a non-2xx response into the error state', async () => {
  const ctx = loadPanel(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  await vm.runInContext('refreshUnlaunchedCard()', ctx);
  const state = vm.runInContext('unlaunchedCardState', ctx);
  assert.equal(state.status, 'error');
  assert.equal(state.error, 'HTTP 503');
});

test('a network failure turns into the error state, never a throw', async () => {
  const ctx = loadPanel(async () => { throw new Error('ECONNREFUSED'); });
  await vm.runInContext('refreshUnlaunchedCard()', ctx);
  const state = vm.runInContext('unlaunchedCardState', ctx);
  assert.equal(state.status, 'error');
  assert.equal(state.error, 'ECONNREFUSED');
});

test('a 200 response carrying {error} from the route becomes the error state, not the empty state', async () => {
  const ctx = loadPanel(async () => ({ ok: true, status: 200, json: async () => ({ error: 'the detector printed no JSON' }) }));
  await vm.runInContext('refreshUnlaunchedCard()', ctx);
  const state = vm.runInContext('unlaunchedCardState', ctx);
  assert.equal(state.status, 'error');
  assert.equal(state.error, 'the detector printed no JSON');
});

test('no timer of any kind in the panel (fetch once per open, never a poll)', () => {
  assert.doesNotMatch(SRC, /setInterval/);
  assert.doesNotMatch(SRC, /setTimeout/);
});

test('wiring: script loaded after cloud-spend-panel.js; renderWorkers fetches on non-poll only and appends the card', () => {
  const root = path.join(__dirname, '..', '..');
  const index = fs.readFileSync(path.join(root, 'templates', 'index.html'), 'utf8');
  assert.ok(index.indexOf('unlaunched-workers-panel.js') > index.indexOf('cloud-spend-panel.js'));
  const tab = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');
  assert.match(tab, /if \(opening && typeof refreshUnlaunchedCard === 'function'\) refreshUnlaunchedCard\(\);/);
  assert.match(tab, /renderUnlaunchedSection\(\)/);
});
