'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { orderReviewItems } = require('../src/review-picker.js');

const PICKER = path.join(__dirname, '..', 'src', 'review-picker.js');

const home = { project: 'home', id: 'H-1', tier: 'premium', mtime: 1, critical: false };
const critical = { project: 'lend', id: 'HUB0145-01', tier: 'standard', mtime: 5, critical: true };
const piece = { project: 'lend', id: 'HUB0145-01-02', tier: 'standard', mtime: 2, critical: true };
const third = { project: 'third', id: 'T-1', tier: 'premium', mtime: 3, critical: false };
const dupId = { project: 'third', id: 'H-1', tier: 'standard', mtime: 4, critical: false };
const items = [critical, piece, home, third, dupId];
const keys = (list) => list.map((i) => `${i.project}/${i.id}`);

test('critical items come first, then premium, then mtime', () => {
  assert.deepStrictEqual(keys(orderReviewItems(items)), [
    'lend/HUB0145-01-02', 'lend/HUB0145-01', 'home/H-1', 'third/T-1', 'third/H-1',
  ]);
});

test('no critical item falls back to premium then mtime', () => {
  const none = items.map((i) => ({ ...i, critical: false }));
  assert.deepStrictEqual(keys(orderReviewItems(none)), [
    'home/H-1', 'third/T-1', 'lend/HUB0145-01-02', 'third/H-1', 'lend/HUB0145-01',
  ]);
});

test('output length equals input length', () => {
  assert.strictEqual(orderReviewItems(items).length, items.length);
});

test('input array is not mutated', () => {
  const snap = JSON.stringify(items);
  orderReviewItems(items);
  assert.strictEqual(JSON.stringify(items), snap);
});

// --- CLI, on temporary folders only ---

// records: [{ name, body (object or raw string), mtime (seconds) }]. criticalBody: object written to critical-state.json, or undefined for a missing file.
function runCase(records, criticalBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-picker-'));
  try {
    const reviewDir = path.join(root, 'queue', 'review');
    fs.mkdirSync(reviewDir, { recursive: true });
    for (const r of records) {
      const file = path.join(reviewDir, r.name);
      fs.writeFileSync(file, typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
      fs.utimesSync(file, r.mtime, r.mtime);
    }
    const criticalPath = path.join(root, 'critical-state.json');
    if (criticalBody !== undefined) fs.writeFileSync(criticalPath, JSON.stringify(criticalBody));
    const out = spawnSync(process.execPath, [PICKER, reviewDir, criticalPath, 'lend'], { encoding: 'utf8' });
    assert.strictEqual(out.status, 0, out.stderr);
    return out.stdout.split('\n').filter(Boolean).map((line) => line.split('\t'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('CLI: a listed feature first and a listed task second prints the task first as critical', () => {
  const rows = runCase(
    [
      { name: 'OLD.json', body: { id: 'OLD-1', premiumPriority: true }, mtime: 1000 },
      { name: 'HUB0145-01.json', body: { id: 'HUB0145-01' }, mtime: 3000 },
    ],
    { type: 'feature', id: 'some-feat', items: [{ type: 'feature', id: 'some-feat' }, { type: 'task', id: 'HUB0145-01' }] },
  );
  assert.deepStrictEqual(rows[0].slice(0, 4), ['lend', 'HUB0145-01.json', 'HUB0145-01', 'critical']);
  assert.strictEqual(rows[0][4], '1');
  assert.strictEqual(rows[1][3], 'premium');
});

test('CLI: a review whose featureSlug is a listed feature goes before older and premium reviews', () => {
  const rows = runCase(
    [
      { name: 'OLD-P.json', body: { id: 'OLD-P', premiumPriority: true }, mtime: 1000 },
      { name: 'OLD-S.json', body: { id: 'OLD-S' }, mtime: 1500 },
      { name: 'FEAT-T.json', body: { id: 'T-9', featureSlug: 'feat-a' }, mtime: 3000 },
    ],
    { type: 'feature', id: 'feat-a' },
  );
  assert.deepStrictEqual(rows.map((r) => r[1]), ['FEAT-T.json', 'OLD-P.json', 'OLD-S.json']);
  assert.strictEqual(rows[0][3], 'critical');
});

test('CLI: a critical file with only top-level keys (no items array) still orders its task', () => {
  const rows = runCase(
    [
      { name: 'OLD.json', body: { id: 'OLD-1', premiumPriority: true }, mtime: 1000 },
      { name: 'HUB0145-01.json', body: { id: 'HUB0145-01' }, mtime: 3000 },
    ],
    { type: 'task', id: 'HUB0145-01', setAt: null, setBy: null },
  );
  assert.deepStrictEqual(rows[0].slice(2, 4), ['HUB0145-01', 'critical']);
});

test('CLI: a missing critical file orders reviews by premium, then age', () => {
  const rows = runCase(
    [
      { name: 'P.json', body: { id: 'P-1', premiumPriority: true }, mtime: 3000 },
      { name: 'S-NEW.json', body: { id: 'S-NEW' }, mtime: 2000 },
      { name: 'S-OLD.json', body: { id: 'S-OLD' }, mtime: 1000 },
    ],
    undefined,
  );
  assert.deepStrictEqual(rows.map((r) => [r[2], r[3]]), [['P-1', 'premium'], ['S-OLD', 'rest'], ['S-NEW', 'rest']]);
});

test('CLI: an unreadable review record is skipped and the rest are still ordered', () => {
  const rows = runCase(
    [
      { name: 'BROKEN.json', body: '{not json', mtime: 1000 },
      { name: 'GOOD.json', body: { id: 'GOOD' }, mtime: 2000 },
    ],
    { type: 'task', id: 'GOOD' },
  );
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0].slice(2, 4), ['GOOD', 'critical']);
});
