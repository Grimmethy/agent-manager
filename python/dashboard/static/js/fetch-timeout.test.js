'use strict';

// Unit tests for fetchJsonUncached retry-on-timeout behavior.
// fetchJsonUncached is not exported, so we load core-ui.js into a vm sandbox with
// stubbed fetch / AbortController / setTimeout / clearTimeout and pull the function
// out of that context.
//
// Run: node --test python/dashboard/static/js/fetch-timeout.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeAbortController() {
  let listeners = [];
  let aborted = false;
  const signal = {
    get aborted() { return aborted; },
    addEventListener: function (_type, fn) {
      listeners.push(fn);
      if (aborted) { fn(); }
    },
  };
  const controller = { signal: signal };
  controller.abort = function () {
    aborted = true;
    for (let i = 0; i < listeners.length; i++) { listeners[i](); }
  };
  return controller;
}

function loadSandbox(overrides) {
  overrides = overrides || {};
  const ctx = {
    console: console,
    document: { getElementById: function () { return null; } },
    window: {},
    localStorage: { getItem: function () { return null; }, setItem: function () {} },
    AbortController: function () { return makeAbortController(); },
    setTimeout: function (fn) { fn(); return 1; },
    clearTimeout: function () {},
    fetch: function () { throw new Error('fetch was not stubbed'); },
  };
  for (const key in overrides) {
    if (overrides.hasOwnProperty(key)) { ctx[key] = overrides[key]; }
  }
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'core-ui.js'), 'utf8'), ctx, {
    filename: 'core-ui.js',
  });
  return ctx;
}

// Case A: first attempt times out, retry succeeds.
test('fetchJsonUncached: first attempt times out, retry succeeds -- resolves with no error', async function () {
  let callCount = 0;
  const ctx = loadSandbox({
    fetch: function (url, init) {
      callCount = callCount + 1;
      if (callCount === 1) {
        // Wait a tick for the timeout to fire and abort the signal, then reject.
        return new Promise(function (resolve, reject) {
          const signal = init.signal;
          signal.addEventListener('abort', function () {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Promise.resolve({ ok: true, json: function () { return Promise.resolve({ tasks: ['retry-wins'] }); } });
    },
  });
  const result = await ctx.fetchJsonUncached('/api/test-a', 100);
  assert.deepEqual(result, { tasks: ['retry-wins'] }, 'retry should resolve with the JSON body');
  assert.equal(callCount, 2, 'fetch must be called exactly twice');
});

// Case B: both attempts time out.
test('fetchJsonUncached: both attempts time out -- rejects with the timed out after message', async function () {
  let callCount = 0;
  const ctx = loadSandbox({
    fetch: function (url, init) {
      callCount = callCount + 1;
      return new Promise(function (_resolve, reject) {
        const signal = init.signal;
        signal.addEventListener('abort', function () {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    },
  });
  await assert.rejects(
    function () { return ctx.fetchJsonUncached('/api/test-b', 100); },
    function (e) {
      assert.equal(callCount, 2, 'fetch must be called exactly twice');
      assert.match(e.message, /^\/api\/test-b -> timed out after 0\.1s$/, 'message format must match the existing template');
      return true;
    },
  );
});

// Case C: non-ok status -- throws, is not retried, and records the URL in fetchFailures.
test('fetchJsonUncached: non-ok status -- throws and records the URL in fetchFailures', async function () {
  let callCount = 0;
  const ctx = loadSandbox({
    fetch: function () {
      callCount = callCount + 1;
      return Promise.resolve({ ok: false, status: 500, json: function () { return Promise.resolve({}); } });
    },
  });
  await assert.rejects(
    function () { return ctx.fetchJsonUncached('/api/test-c', 100); },
    function (e) {
      assert.equal(e.message, '/api/test-c -> 500', 'message must include the URL and status');
      return true;
    },
  );
  assert.equal(callCount, 1, 'a non-ok response is not retried');
  const failures = vm.runInContext('fetchFailures', ctx);
  assert.ok(failures.has('/api/test-c'), 'failed URL must be recorded in fetchFailures');
  assert.equal(failures.get('/api/test-c').message, '/api/test-c -> 500');
});
