// Tests for owner-holds-strip.js and its wiring in workers-tab.js. Run: node --test python/dashboard/static/js/owner-holds-strip.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dir = __dirname;
const stripSrc = fs.readFileSync(path.join(dir, 'owner-holds-strip.js'), 'utf8');
const workersSrc = fs.readFileSync(path.join(dir, 'workers-tab.js'), 'utf8');

function loadStrip(fetchImpl) {
  const sandbox = { fetch: fetchImpl, console };
  vm.createContext(sandbox);
  vm.runInContext(stripSrc + '\n', sandbox);
  return sandbox;
}

test('strip module has no timers', () => {
  assert.doesNotMatch(stripSrc, /setInterval|setTimeout/);
});

test('builder returns empty string when not configured or no rows', () => {
  const s = loadStrip(null);
  assert.strictEqual(s.buildOwnerHoldsStripHtml({ configured: false }), '');
  assert.strictEqual(s.buildOwnerHoldsStripHtml({ configured: true, rows: [] }), '');
  assert.strictEqual(s.buildOwnerHoldsStripHtml(null), '');
});

test('builder renders rows and escapes markup', () => {
  const s = loadStrip(null);
  const html = s.buildOwnerHoldsStripHtml({ configured: true, total: 1, rows: [{ source: 'x', taskId: 'T1', title: '<b>hi</b>', ageS: 90 }] });
  assert.match(html, /owner-holds-strip/);
  assert.match(html, /data-open-task-anywhere="T1"/);
  assert.match(html, /&lt;b&gt;hi&lt;\/b&gt;/);
  assert.match(html, /1m ago/);
});

test('refresh stores the fetched strip and keeps last good on failure', async () => {
  const body = { configured: true, total: 1, rows: [{ source: 's', taskId: 'T2' }] };
  const ok = loadStrip(async () => ({ ok: true, json: async () => body }));
  await ok.refreshOwnerHoldsStrip();
  assert.match(ok.getOwnerHoldsStripHtml(), /T2/);
  ok.fetch = async () => { throw new Error('down'); };
  await ok.refreshOwnerHoldsStrip();
  assert.match(ok.getOwnerHoldsStripHtml(), /T2/);
});

test('workers-tab fetches owner-holds only on the non-poll path', () => {
  const guard = workersSrc.match(/if \(!isPoll\) await refreshOwnerHoldsStrip\(\);/g) || [];
  assert.strictEqual(guard.length, 1, 'the !isPoll guard must appear exactly once');
  const start = workersSrc.indexOf('const [instances, workerModels');
  const end = workersSrc.indexOf(']);', start);
  assert.ok(start > 0 && end > start, 'Promise.all block not found');
  assert.doesNotMatch(workersSrc.slice(start, end), /owner-holds|refreshOwnerHoldsStrip/);
  assert.ok(workersSrc.indexOf('if (!isPoll) await refreshOwnerHoldsStrip();') < start, 'guard must come before Promise.all');
});

test('workers-tab draws the cached strip at the top of #main', () => {
  assert.match(workersSrc, /main\.innerHTML = ownerHoldsStrip \+ /);
});
