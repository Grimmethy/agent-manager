const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  PAGE_SIZE, blockedPageCount, clampBlockedPage, pageBlockedRows, renderBlockedRow, renderBlockedPage, archiveBlockedRow
} = require('./blocked-listing.js');

function makeRows(n) {
  const rows = [];
  for (let i = 1; i <= n; i++) {
    rows.push({ id: 'T-' + i, blockedReason: i === 3 || i === 26 ? 'same reason' : 'reason ' + i });
  }
  return rows;
}

test('26 rows at page size 25: page 1 is rows 1-25, page 2 is exactly row 26, each once', () => {
  const rows = makeRows(26);
  const p1 = pageBlockedRows(rows, 1, 25);
  const p2 = pageBlockedRows(rows, 2, 25);
  assert.equal(p1.length, 25);
  assert.deepEqual(p1.map(r => r.id), rows.slice(0, 25).map(r => r.id));
  assert.deepEqual(p2.map(r => r.id), ['T-26']);
  const all = [...p1, ...p2].map(r => r.id);
  assert.equal(new Set(all).size, 26);
  assert.equal(all.length, 26);
});

test('rows with identical block reasons both survive paging', () => {
  const rows = [
    { id: 'A', blockedReason: 'same' },
    { id: 'B', blockedReason: 'same' }
  ];
  const p1 = pageBlockedRows(rows, 1, 1);
  const p2 = pageBlockedRows(rows, 2, 1);
  assert.deepEqual(p1.map(r => r.id), ['A']);
  assert.deepEqual(p2.map(r => r.id), ['B']);
});

test('page beyond the last is clamped to the last page', () => {
  const rows = makeRows(26);
  assert.equal(clampBlockedPage(99, blockedPageCount(rows, 25)), 2);
  assert.deepEqual(pageBlockedRows(rows, 99, 25).map(r => r.id), ['T-26']);
});

test('empty list has one valid page with zero rows', () => {
  assert.equal(blockedPageCount([], 25), 1);
  assert.deepEqual(pageBlockedRows([], 1, 25), []);
  assert.deepEqual(pageBlockedRows([], 5, 25), []);
});

test('the page size the module uses is 25', () => {
  assert.equal(PAGE_SIZE, 25);
  assert.equal(blockedPageCount(makeRows(26)), 2);
  assert.equal(pageBlockedRows(makeRows(26), 1).length, 25);
});

test('archive with a 409 response returns ok:false and leaves the rows unchanged', async () => {
  const rows = makeRows(3);
  const snapshot = JSON.stringify(rows);
  const result = await archiveBlockedRow('T-2', async () => ({ ok: false, status: 409 }));
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(rows.length, 3);
  assert.equal(JSON.stringify(rows), snapshot);
});

test('archive whose post throws returns ok:false', async () => {
  const result = await archiveBlockedRow('T-1', async () => { throw new Error('network down'); });
  assert.equal(result.ok, false);
  assert.match(result.error, /network down/);
});

test('archive success posts to the archive route with the id encoded', async () => {
  let called = null;
  const result = await archiveBlockedRow('a/b', async (url) => { called = url; return { ok: true, status: 200 }; });
  assert.deepEqual(result, { ok: true });
  assert.equal(called, '/api/task/blocked/a%2Fb/archive');
});

test('each rendered row has the id, the reason, Archive and Requeue, and a wrapping style on the id', () => {
  const html = renderBlockedRow({ id: 'HUB0042-long-id', blockedReason: 'stalled at review' });
  assert.match(html, /HUB0042-long-id/);
  assert.match(html, /stalled at review/);
  assert.match(html, />Archive</);
  assert.match(html, />Requeue</);
  assert.match(html, /overflow-wrap: anywhere/);
});

test('renderBlockedPage reports the page label and Prev/Next state', () => {
  const rows = makeRows(26);
  const p2 = renderBlockedPage(rows, 2);
  assert.equal(p2.label, 'page 2 of 2');
  assert.equal(p2.prevDisabled, false);
  assert.equal(p2.nextDisabled, true);
  const p1 = renderBlockedPage(rows, 1);
  assert.equal(p1.prevDisabled, true);
  assert.equal(p1.nextDisabled, false);
});
