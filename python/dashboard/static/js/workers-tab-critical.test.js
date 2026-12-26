'use strict';

// FF-28: renderWorkers integration with critical-lines.js.
// Run: node --test python/dashboard/static/js/workers-tab-critical.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// Load the critical-lines helpers we are wiring into renderWorkers.
const { criticalLines, renderCriticalLines } = require('./critical-lines.js');

// Minimal DOM stubs.
function stubDoc() {
  return {
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      style: {},
      textContent: '',
      className: '',
      ownerDocument: stubDoc(),
    }),
  };
}
function stubContainer() {
  const c = { children: [] };
  c.replaceChildren = () => { c.children = []; };
  c.appendChild = (el) => { c.children.push(el); return el; };
  return c;
}

// Stub fetchJson to return controlled responses.
function makeFetchJson(env) {
  return async (url) => {
    if (env.failRoute && url === '/api/critical') throw new Error('route unreachable');
    if (env.response) return env.response;
    return {};
  };
}

// Simulate the FF-28 block inside renderWorkers without importing workers-tab.js
// (which has heavy DOM/browser dependencies). We exercise the same control flow.
async function simulateCriticalBlock(fetchJsonImpl, hasCriticalLines, hasRenderCriticalLines) {
  const criticalLinesFn = hasCriticalLines ? criticalLines : null;
  const renderCriticalLinesFn = hasRenderCriticalLines ? renderCriticalLines : null;

  let renderedLines = [];
  let renderedInto = null;
  const container = stubContainer();

  try {
    const crit = await fetchJsonImpl('/api/critical');
    const items = (crit && Array.isArray(crit.items)) ? crit.items : [];
    const claims = (crit && Array.isArray(crit.claims)) ? crit.claims : [];
    const lines = criticalLinesFn ? criticalLinesFn(items, claims) : ['Critical: unavailable'];
    if (renderCriticalLinesFn) {
      renderCriticalLinesFn(container, lines, stubDoc());
      renderedLines = container.children.map((el) => el.textContent);
    } else {
      container.textContent = lines.join('\n');
      renderedLines = [container.textContent];
    }
    renderedInto = 'container';
  } catch (e) {
    container.textContent = 'Critical: owner — route unavailable';
    renderedLines = [container.textContent];
    renderedInto = 'failure';
  }
  return { lines: renderedLines, into: renderedInto };
}

test('success case: renders one line per critical item', async () => {
  const result = await simulateCriticalBlock(
    async () => ({
      items: [{ type: 'feature', id: 'feat-a' }],
      claims: [{ ts: '2026-12-22T10:00:00Z', taskId: 'adhoc-1', lane: 'grimm-escalation', critical: 'feature feat-a' }],
    }),
    true, true,
  );
  assert.equal(result.into, 'container');
  assert.equal(result.lines.length, 1);
  assert.match(result.lines[0], /^Critical: feature feat-a · task adhoc-1 · lane grimm-escalation$/);
});

test('route unreachable: shows owner fallback line', async () => {
  const result = await simulateCriticalBlock(
    makeFetchJson({ failRoute: true }),
    true, true,
  );
  assert.equal(result.into, 'failure');
  assert.deepEqual(result.lines, ['Critical: owner — route unavailable']);
});

test('renderer missing: falls back to textContent', async () => {
  const result = await simulateCriticalBlock(
    async () => ({ items: [], claims: [] }),
    true, false,
  );
  assert.equal(result.into, 'container');
  assert.deepEqual(result.lines, ['Critical: idle']);
});

// Lane-idle branch of renderWorkers (workers-tab.js): the real function runs in a bare vm context with stubbed globals.
function renderWorkersWithLaneIdle(laneIdle) {
  const vm = require('vm');
  const mainEl = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const replies = {
    '/api/instances': [{ instanceId: 'reviewer', status: 'idle', stale: false, processAlive: true, currentTaskId: null, pid: 1, model: 'm', heartbeatAgeSeconds: 1 }],
    '/api/worker-models': {},
    '/api/models/cost-summary': {},
    '/api/feature-rank': { synced: true },
    '/api/lanes/idle?days=7': laneIdle,
  };
  const ctx = vm.createContext({
    console,
    document: { getElementById: (id) => (id === 'main' ? mainEl : null) },
    window: { scrollTo() {} },
    scrollY: 0,
    confirm: () => false,
    fetch: async () => ({ ok: true, status: 200 }),
    fetchJson: async (url) => (url in replies ? replies[url] : null),
    expandedWorkerId: null,
    pendingWorkerAssign: {},
    selectedWorkerTaskType: {},
    completedTasksLog: [{}],
    completedTasksLoading: false,
    completedTasksExhausted: true,
    completedTasksObserver: null,
    criticalPaint() {},
    setupCompletedTasksObserver() {},
    loadMoreCompletedTasks() {},
    renderStaleCheck() { return () => false; },
    renderRefreshCardSection() { return ''; },
    getOwnerHoldsStripHtml() { return ''; },
    refreshOwnerHoldsStrip: async () => {},
    refreshUnlaunchedCard() {},
    refreshDeveloperCasesLine() {},
    refreshStrandedSources() {},
    workerAssignableState: () => ({ items: [], failed: false, loading: false }),
    renderCompletedTasksSection: () => '',
    escapeHtml: (s) => String(s),
    escapeAttr: (s) => String(s),
  });
  for (const file of ['lane-idle-panel.js', 'workers-tab.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), ctx, { filename: file });
  }
  // Helpers renderWorkers calls that live in other browser scripts: any bare call not defined by now gets an inert stub.
  const src = fs.readFileSync(path.join(__dirname, 'workers-tab.js'), 'utf8');
  for (const name of new Set([...src.matchAll(/(?<![.\w])([A-Za-z_]\w*)\(/g)].map((m) => m[1]))) {
    let kind;
    try { kind = vm.runInContext(`typeof ${name}`, ctx); } catch { continue; }
    if (kind === 'undefined') ctx[name] = () => '';
  }
  return vm.runInContext('renderWorkers(true)', ctx).then(() => mainEl.innerHTML);
}

test('renderWorkers: a null lane-idle value renders the one-line error, not the panel', async () => {
  const html = await renderWorkersWithLaneIdle(null);
  assert.match(html, /Lane idle data unavailable/);
  assert.doesNotMatch(html, /lane-idle-lane/);
});

test('renderWorkers: a lane-idle array renders the lane panel, not the error', async () => {
  const rows = [{ lane: 'worker-1', day: 'total', onHours: 10, busyHours: 5, busyShare: 0.5, idle: { noWork: 5, budgetHold: 0, gpuWait: 0, unknown: 0 } }];
  const html = await renderWorkersWithLaneIdle(rows);
  assert.match(html, /lane-idle-lane/);
  assert.doesNotMatch(html, /Lane idle data unavailable/);
});
