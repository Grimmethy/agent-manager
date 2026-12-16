'use strict';

// renderWorkerCard (workers-tab.js): the per-instance card builder extracted from renderWorkers.
// Loads workers-tab.js into a bare vm context (same approach as workers-tab-assignable.test.js);
// helper functions defined in other dashboard scripts are stubbed on the sandbox.
// Run: node --test python/dashboard/static/js/workers-tab-card-builder.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadWorkersTab() {
  const sandbox = {
    console, setInterval: () => 0, setTimeout: () => 0, document: {}, window: {}, localStorage: {},
    buildWorkerModelSelectHtml: () => '',
    buildTaskPickerHtml: () => '',
    statusBadgeClass: () => 'idle',
    statusLabel: () => 'idle',
    workerStaleBadge: () => ({ cls: 'warn', label: 'stale' }),
    fmtAge: () => '2s',
    fmtDuration: () => '5s',
    fmtUsd: (x) => '$' + Number(x).toFixed(2),
    escapeAttr: (x) => String(x),
    escapeHtml: (x) => String(x),
    hubTag: (h) => String(h && h.label),
    trajectoryLinkHtml: () => '',
    strandedClaimLabel: () => '',
    sitePauseInfo: () => null,
    renderRunLogList: () => '',
    renderRecentTasksList: () => '',
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8'), ctx, { filename: 'workers-tab.js' });
  return ctx;
}

function fullCtx(overrides = {}) {
  return Object.assign({
    workerModels: { overrides: {} },
    overrides: {},
    assignableByInstance: {},
    assignableFetchFailedIds: new Set(),
    assignableLoadingIds: new Set(),
    selectedWorkerTaskType: {},
    gpuSessionActive: false,
    costByInstance: { 'worker-3090': 1.23 },
    pendingWorkerAssign: {},
    expandedWorkerId: null,
    recentTasks: null,
  }, overrides);
}

const inst = {
  instanceId: 'worker-3090', status: 'idle', stale: false, pid: 1234, model: 'qwen',
  heartbeatAgeSeconds: 2, stateAgeSeconds: 5, currentTaskId: null, currentPass: null,
};

test('renderWorkerCard: full ctx yields a card with no undefined text and the cost line', () => {
  const ctx = loadWorkersTab();
  const html = vm.runInContext('renderWorkerCard', ctx)(inst, fullCtx());
  assert.equal(typeof html, 'string');
  assert.ok(html.includes('data-instance-id="worker-3090"'), 'card root present');
  assert.ok(!html.includes('undefined'), 'no undefined in output');
  assert.ok(html.includes('$1.23 est. API cost'), 'cost line rendered');
});

test('renderWorkerCard: a worker with no cost entry gets no cost line', () => {
  const ctx = loadWorkersTab();
  const html = vm.runInContext('renderWorkerCard', ctx)(inst, fullCtx({ costByInstance: {} }));
  assert.ok(!html.includes('est. API cost'));
  assert.ok(!html.includes('undefined'));
});
