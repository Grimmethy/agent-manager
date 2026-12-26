'use strict';
// Run: node --test python/dashboard/tests/test_workers_tab_optimistic.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'static', 'js', 'workers-tab.js');
const SRC_TEXT = fs.readFileSync(SRC, 'utf8');

// workers-tab.js is a plain global script with no exports, so it is evaluated in a fresh
// vm context. Stubs are injected as context globals; renderWorkers is replaced after load
// so the test can count calls without touching the DOM.
function load({ confirmResult = true, fetchImpl }) {
  const calls = { fetch: 0, render: 0, alerts: [] };
  const ctx = {
    pendingWorkerAssign: {},
    selectedWorkerTaskType: {},
    confirm: () => confirmResult,
    alert: (m) => { calls.alerts.push(m); },
    fetch: (...args) => { calls.fetch++; return fetchImpl(...args); },
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC_TEXT, ctx, { filename: 'workers-tab.js' });
  ctx.renderWorkers = async () => { calls.render++; };
  return { ctx, calls };
}

const okResp = { ok: true, status: 200, statusText: 'OK' };
const badResp = { ok: false, status: 500, statusText: 'Internal Server Error' };

test('success keeps the optimistic marker and clears the chosen type', async () => {
  const { ctx, calls } = load({ fetchImpl: async () => okResp });
  ctx.selectedWorkerTaskType['worker-1'] = 'coding';
  await ctx.setWorkerTask('worker-1', 'T1', 'Title', undefined);
  assert.equal(ctx.pendingWorkerAssign['worker-1'], 'T1');
  assert.equal('worker-1' in ctx.selectedWorkerTaskType, false);
  assert.equal(calls.fetch, 1);
  assert.equal(calls.alerts.length, 0);
});

test('non-ok response restores prior values, calls renderWorkers and alerts', async () => {
  const { ctx, calls } = load({ fetchImpl: async () => badResp });
  ctx.pendingWorkerAssign['worker-1'] = 'OLD';
  ctx.selectedWorkerTaskType['worker-1'] = 'coding';
  await ctx.setWorkerTask('worker-1', 'T1', 'Title', undefined);
  assert.equal(ctx.pendingWorkerAssign['worker-1'], 'OLD');
  assert.equal(ctx.selectedWorkerTaskType['worker-1'], 'coding');
  assert.ok(calls.render >= 2, 'renderWorkers should run before the fetch and again on rollback');
  assert.equal(calls.alerts.length, 1);
});

test('thrown fetch deletes marker keys that were absent before, calls renderWorkers and alerts', async () => {
  const { ctx, calls } = load({ fetchImpl: async () => { throw new Error('network down'); } });
  await ctx.setWorkerTask('worker-1', 'T1', 'Title', undefined);
  assert.equal('worker-1' in ctx.pendingWorkerAssign, false);
  assert.equal('worker-1' in ctx.selectedWorkerTaskType, false);
  assert.ok(calls.render >= 2, 'renderWorkers should run before the fetch and again on rollback');
  assert.equal(calls.alerts.length, 1);
  assert.match(calls.alerts[0], /network down/);
});

test('cancelled confirm leaves no marker, keeps the chosen type and makes no fetch call', async () => {
  const { ctx, calls } = load({ confirmResult: false, fetchImpl: async () => okResp });
  ctx.selectedWorkerTaskType['worker-1'] = 'coding';
  await ctx.setWorkerTask('worker-1', 'T1', 'Title', undefined);
  assert.equal('worker-1' in ctx.pendingWorkerAssign, false);
  assert.equal(ctx.selectedWorkerTaskType['worker-1'], 'coding');
  assert.equal(calls.fetch, 0);
});
