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
