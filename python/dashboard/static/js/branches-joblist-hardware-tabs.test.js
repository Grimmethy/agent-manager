'use strict';

// Unit tests for the stuck-copies helpers in branches-joblist-hardware-tabs.js
// (fetchStuckCopies and stuckCopiesLineHtml). The file is a plain global <script>, so it is
// loaded into a vm context with the few browser globals it touches stubbed. Functions
// declared at the top level of the script are read back from that context.
//
// Run: node --test python/dashboard/static/js/branches-joblist-hardware-tabs.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadBranchesScript() {
  const ctx = {
    console,
    document: { getElementById: () => ({ innerHTML: '' }) },
    escapeHtml: (s) => String(s == null ? '' : s),
    fetchJson: () => { throw new Error('fetchJson not stubbed for this test'); },
  };
  vm.createContext(ctx);
  const file = path.join(__dirname, 'branches-joblist-hardware-tabs.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: 'branches-joblist-hardware-tabs.js' });
  return ctx;
}

const WRAP = '<div class="meta" style="font-size:14px;overflow-wrap:anywhere">';

test('fetchStuckCopies returns null when fetchJson rejects', async () => {
  const ctx = loadBranchesScript();
  ctx.fetchJson = () => Promise.reject(new Error('HTTP 500'));
  const result = await ctx.fetchStuckCopies();
  assert.strictEqual(result, null);
});

test('fetchStuckCopies returns the payload and requests the endpoint with an 8s timeout', async () => {
  const ctx = loadBranchesScript();
  const calls = [];
  const payload = [{ repo: 'agent-manager', state: 'ahead', since: '2026-03-04T05:06:07Z' }];
  ctx.fetchJson = (url, opts) => { calls.push({ url, opts }); return Promise.resolve(payload); };
  const result = await ctx.fetchStuckCopies();
  // vm-context objects have a different prototype than this realm's, so compare serialized values.
  assert.equal(JSON.stringify(result), JSON.stringify(payload));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/git/stuck-copies');
  assert.equal(JSON.stringify(calls[0].opts), JSON.stringify({ timeoutMs: 8000 }));
});

test('stuckCopiesLineHtml: non-array input renders the could-not-be-read line', () => {
  const ctx = loadBranchesScript();
  assert.equal(
    ctx.stuckCopiesLineHtml(null),
    '<div class="meta" style="font-size:14px">Stuck copies could not be read.</div>',
  );
  assert.equal(
    ctx.stuckCopiesLineHtml('x'),
    '<div class="meta" style="font-size:14px">Stuck copies could not be read.</div>',
  );
});

test('stuckCopiesLineHtml: an empty array renders the zero-copies line', () => {
  const ctx = loadBranchesScript();
  assert.equal(
    ctx.stuckCopiesLineHtml([]),
    '<div class="meta" style="font-size:14px">0 copies stuck</div>',
  );
});

test('stuckCopiesLineHtml: a single known-state copy uses singular "copy" and a date-only since', () => {
  const ctx = loadBranchesScript();
  assert.equal(
    ctx.stuckCopiesLineHtml([{ repo: 'agent-manager', state: 'ahead', since: '2026-03-04T05:06:07Z' }]),
    WRAP + '1 copy stuck: agent-manager since 2026-03-04</div>',
  );
});

test('stuckCopiesLineHtml: two copies use plural "copies" and join with ", "', () => {
  const ctx = loadBranchesScript();
  assert.equal(
    ctx.stuckCopiesLineHtml([
      { repo: 'a', state: 'ahead', since: '2026-01-02T00:00:00Z' },
      { repo: 'b', state: 'ahead', since: '2026-02-03T00:00:00Z' },
    ]),
    WRAP + '2 copies stuck: a since 2026-01-02, b since 2026-02-03</div>',
  );
});

test('stuckCopiesLineHtml: an unknown-state copy renders "(unknown)" and a known one renders "since"', () => {
  const ctx = loadBranchesScript();
  assert.equal(
    ctx.stuckCopiesLineHtml([
      { repo: 'gone', state: 'unknown' },
      { repo: 'live', state: 'behind', since: '2026-05-06T00:00:00Z' },
    ]),
    WRAP + '2 copies stuck: gone (unknown), live since 2026-05-06</div>',
  );
});

test('stuckCopiesLineHtml: a missing since renders an empty date, not the text undefined', () => {
  const ctx = loadBranchesScript();
  assert.equal(
    ctx.stuckCopiesLineHtml([{ repo: 'nodate', state: 'ahead' }]),
    WRAP + '1 copy stuck: nodate since </div>',
  );
});
