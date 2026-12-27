'use strict';

// Test for the 15-second timeout on ensurePluginTabStarted (HUB1310 3/3).
// Verifies that when the /api/plugins/<name>/ensure-started POST never resolves,
// the timeout fires, an error panel with retry control renders, and the function
// returns a value other than 'ready' so the caller takes its non-ready branch.
//
// Run: node --test scripts/core-ui-ensure-timeout.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// A minimal fake timer system: replaces setTimeout/clearTimeout in the sandbox
// with a manual clock that the test advances explicitly. This works in all
// supported Node versions (no useFakeTimers API needed).
function makeFakeTimers() {
  let now = 0;
  const timers = []; // {id, fn, due, clearRef}
  let nextId = 1;

  const fakeSetTimeout = (fn, ms) => {
    const id = nextId++;
    const due = now + (ms || 0);
    const ref = { id, clearRef: null };
    timers.push({ id, fn, due, active: true });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.active = false;
  };

  const tick = (delta) => {
    now += delta;
    // Fire all timers that are due, in order.
    let fired = true;
    while (fired) {
      fired = false;
      timers.sort((a, b) => a.due - b.due || a.id - b.id);
      for (const t of timers) {
        if (t.active && t.due <= now) {
          t.active = false;
          t.fn();
          fired = true;
        }
      }
    }
  };

  const reset = () => {
    now = 0;
    timers.length = 0;
    nextId = 1;
  };

  return { setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, tick, reset, now: () => now };
}

// Build a sandbox that mirrors the browser globals core-ui.js expects.
function buildSandbox(fakeTimers) {
  const sandbox = {
    console,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    AbortController: globalThis.AbortController,
    Promise,
    Error,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    Date,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
    RegExp,
    Map,
    Set,
    Symbol,
    Infinity,
    NaN,
    undefined,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURI,
    decodeURI,
    escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    escapeAttr: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;'),
    skeletonHtml: (opts) => `<div class="skeleton">${opts.caption || ''}</div>`,
    readStoredActiveTab: () => null,
    persistActiveTab: () => {},
    findTabByKey: () => null,
    switchToTab: () => {},
    showTabSkeleton: () => {},
    enterProjectTab: () => {},
    enterBrainDumpTab: () => {},
    enterBranchesTab: () => {},
    enterHygieneTab: () => {},
    renderMain: () => {},
    navTabIcon: () => '',
    navTabPlainLabel: () => '',
    bumpRenderGeneration: () => {},
    renderNav: () => {},
    counts: {},
    pluginRestartState: { restartNeeded: false, behindBy: 0 },
    CORE_TABS: [],
    TABS: [],
    mergePluginTabs: () => [],
    restoreStoredActiveTabOnce: () => {},
    pluginTabRenderers: {},
    pluginTabScriptLoads: {},
    registerPluginTabRenderer: () => {},
    fetchInFlight: new Map(),
    fetchFailures: new Map(),
    FETCH_FAILURE_MEMORY_MS: 30000,
    FIRST_FETCH_RETRY_DELAY_MS: 2000,
    // Stubbed by the test: a fetch that never resolves.
    __stubbedFetch: null,
  };

  sandbox.fetch = (url, opts) => {
    if (sandbox.__stubbedFetch) {
      return sandbox.__stubbedFetch(url, opts);
    }
    // Default: never resolve.
    return new Promise(() => {});
  };

  return sandbox;
}

test('ensurePluginTabStarted: a never-resolving fetch times out at 15s, renders an error panel with retry control, and returns non-ready', async (t) => {
  const fakeTimers = makeFakeTimers();

  const sandbox = buildSandbox(fakeTimers);
  const scriptPath = path.resolve('python/dashboard/static/js/core-ui.js');
  const source = fs.readFileSync(scriptPath, 'utf8');

  const context = vm.createContext(sandbox, { name: 'core-ui-sandbox' });
  vm.runInContext(source, context, { filename: 'core-ui.js' });

  // Stub fetch to NEVER resolve, but listen for abort events so the AbortController
  // pattern works correctly in the sandbox.
  sandbox.__stubbedFetch = (url, opts) => {
    return new Promise((resolve, reject) => {
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('The operation was aborted.');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      }
      // Never resolve normally.
    });
  };

  const tab = {
    key: 'test-plugin',
    label: 'TestPlugin',
    pluginName: 'test-plugin',
    startCommand: 'node server.js',
    processLog: '/tmp/test.log',
  };
  const main = {
    innerHTML: '',
    querySelector: () => null,
  };

  const fn = context.ensurePluginTabStarted;
  const resultPromise = fn(tab, main);

  // Advance time past the 15-second timeout.
  fakeTimers.tick(15001);

  // The function should have settled by now (the AbortController fired).
  const result = await resultPromise;

  assert.notEqual(result, 'ready', 'timeout should return a value other than "ready"');
  assert.equal(result, 'failed', 'timeout should return "failed"');

  // The main element should now hold the error panel with retry control.
  const html = main.innerHTML;
  assert.ok(html.includes('data-plugin-start-timeout'), 'error panel should have the timeout marker');
  assert.ok(html.includes('Retry start'), 'error panel should include a retry control');
  assert.ok(html.includes('15 seconds'), 'error message should mention the 15-second timeout');
  assert.ok(html.includes('the server may still be starting'), 'error message should explain the server may still finish');

  fakeTimers.reset();
});

test('ensurePluginTabStarted: a fast-resolving fetch does NOT time out', async (t) => {
  const fakeTimers = makeFakeTimers();

  const sandbox = buildSandbox(fakeTimers);
  const scriptPath = path.resolve('python/dashboard/static/js/core-ui.js');
  const source = fs.readFileSync(scriptPath, 'utf8');
  const context = vm.createContext(sandbox, { name: 'core-ui-sandbox' });
  vm.runInContext(source, context, { filename: 'core-ui.js' });

  // Stub fetch to resolve immediately with a healthy response.
  sandbox.__stubbedFetch = () => {
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ healthy: true }),
    });
  };

  const tab = {
    key: 'test-plugin',
    label: 'TestPlugin',
    pluginName: 'test-plugin',
    startCommand: 'node server.js',
    processLog: '/tmp/test.log',
  };
  const main = {
    innerHTML: '',
    querySelector: () => null,
  };

  const result = await context.ensurePluginTabStarted(tab, main);
  assert.equal(result, 'ready', 'healthy response should return "ready"');

  fakeTimers.reset();
});
