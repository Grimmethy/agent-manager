// Node tests for python/dashboard/static/js/touchpoints-card.js (node:test, no framework).
// Covers the open-findings chip: it must show the count on success (including 0),
// "open findings: not loaded" on fetch failure / non-200 / missing open_count, and must
// never throw. The touchpoints-chip guard is also re-asserted.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'static', 'js', 'touchpoints-card.js');

// Build a sandbox WITHOUT document (so the module does NOT self-invoke), with a controllable fetch.
// Returns { ctx, elements, addDocument() }.
function makeSandbox(wiredFetch) {
  const elements = new Map();
  const console = { log: () => {}, error: () => {}, warn: () => {} };
  const ctx = vm.createContext({
    console,
    // No document here, so the module's self-invocation block is skipped.
    fetch: wiredFetch || (() => Promise.reject(new Error('fetch not wired'))),
  });
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx, { filename: SRC });
  ctx.elements = elements;
  ctx.addDocument = function () {
    ctx.document = {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, { textContent: '', hidden: true, title: '' });
        return elements.get(id);
      },
    };
  };
  return ctx;
}

// Wait for all pending microtasks to settle.
function drain() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('touchpoints-chip element is still in the template', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'templates', 'index.html'), 'utf8');
  assert.ok(html.includes('id="touchpoints-chip"'), 'touchpoints-chip must remain in index.html');
});

test('open-findings element is in the template after touchpoints-chip', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'templates', 'index.html'), 'utf8');
  assert.ok(html.includes('id="open-findings"'), 'open-findings must be in index.html');
  const tc = html.indexOf('id="touchpoints-chip"');
  const of = html.indexOf('id="open-findings"');
  assert.ok(of > tc, 'open-findings must come after touchpoints-chip');
});

test('refreshOpenFindingsChip: open_count=3 -> "3 open findings"', async () => {
  const ctx = makeSandbox();
  ctx.fetch = () => Promise.resolve({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: () => Promise.resolve({ rows: [{ fix_task_id: 'HUB0001' }], open_count: 3, skipped_lines: 0 }),
  });
  ctx.addDocument();
  ctx.refreshOpenFindingsChip();
  await drain();
  const el = ctx.elements.get('open-findings');
  assert.equal(el.textContent, '3 open findings');
  assert.equal(el.hidden, false);
});

test('refreshOpenFindingsChip: open_count=0 -> "0 open findings" (not hidden)', async () => {
  const ctx = makeSandbox();
  ctx.fetch = () => Promise.resolve({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: () => Promise.resolve({ rows: [], open_count: 0, skipped_lines: 0 }),
  });
  ctx.addDocument();
  ctx.refreshOpenFindingsChip();
  await drain();
  const el = ctx.elements.get('open-findings');
  assert.equal(el.textContent, '0 open findings');
  assert.equal(el.hidden, false);
});

test('refreshOpenFindingsChip: fetch rejects -> "open findings: not loaded"', async () => {
  const ctx = makeSandbox();
  ctx.fetch = () => Promise.reject(new Error('network down'));
  ctx.addDocument();
  ctx.refreshOpenFindingsChip();
  await drain();
  const el = ctx.elements.get('open-findings');
  assert.equal(el.textContent, 'open findings: not loaded');
  assert.equal(el.hidden, false);
  assert.ok(el.title.includes('network down'), `title should mention the error, got: ${el.title}`);
});

test('refreshOpenFindingsChip: non-200 -> "open findings: not loaded"', async () => {
  const ctx = makeSandbox();
  ctx.fetch = () => Promise.resolve({ ok: false, status: 500, statusText: 'Internal Server Error' });
  ctx.addDocument();
  ctx.refreshOpenFindingsChip();
  await drain();
  const el = ctx.elements.get('open-findings');
  assert.equal(el.textContent, 'open findings: not loaded');
  assert.equal(el.hidden, false);
  assert.ok(el.title.includes('500'), `title should mention status, got: ${el.title}`);
});

test('refreshOpenFindingsChip: response missing open_count -> "open findings: not loaded"', async () => {
  const ctx = makeSandbox();
  ctx.fetch = () => Promise.resolve({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: () => Promise.resolve({ rows: [], skipped_lines: 0 }),
  });
  ctx.addDocument();
  ctx.refreshOpenFindingsChip();
  await drain();
  const el = ctx.elements.get('open-findings');
  assert.equal(el.textContent, 'open findings: not loaded');
  assert.equal(el.hidden, false);
});

test('refreshOpenFindingsChip: no document -> does not throw', () => {
  const ctx = vm.createContext({ console: { log: () => {}, error: () => {} } });
  // Strip the document guard: the module self-invokes only when document exists.
  // Re-run the source without document to confirm the guarded block is safe.
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx, { filename: SRC });
  // No crash == pass.
  assert.ok(true);
});

test('the module still exports the original touchpoints helpers alongside the new one', () => {
  const mod = require(SRC);
  assert.equal(typeof mod.touchpointsChipModel, 'function');
  assert.equal(typeof mod.refreshTouchpointsChip, 'function');
  assert.equal(typeof mod.refreshOpenFindingsChip, 'function');
});
