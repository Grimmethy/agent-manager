'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { formatStatus, writeStatus, readStatus } = require('../src/ceo-status-surface.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ceo-status-surface-test-'));
}

test('formatStatus returns the documented shape with categories and unclassified', () => {
  const sweep = {
    before: { 'parked': 2, 'stalled': 1, 'blocked': 3 },
    after: { 'parked': 1, 'stalled': 0, 'blocked': 2 },
    unclassified: ['T-1', 'T-2'],
  };
  const status = formatStatus(sweep);
  assert.equal(typeof status.timestamp, 'string');
  assert.ok(status.timestamp.endsWith('Z'));
  assert.deepEqual(Object.keys(status.categories).sort(), ['blocked', 'parked', 'stalled']);
  assert.deepEqual(status.categories.parked, { before: 2, after: 1 });
  assert.deepEqual(status.categories.stalled, { before: 1, after: 0 });
  assert.deepEqual(status.categories.blocked, { before: 3, after: 2 });
  assert.equal(status.unclassified.count, 2);
  assert.deepEqual(status.unclassified.ids, ['T-1', 'T-2']);
});

test('formatStatus defaults missing sides to 0 and never crashes on empty input', () => {
  const empty = { before: {}, after: {}, unclassified: [] };
  const status = formatStatus(empty);
  assert.deepEqual(status.categories, {});
  assert.deepEqual(status.unclassified.ids, []);
  assert.equal(status.unclassified.count, 0);
});

test('formatStatus includes categories present in only one side', () => {
  const sweep = {
    before: { 'parked': 1 },
    after: { 'parked': 0, 'stalled': 1 },
    unclassified: [],
  };
  const status = formatStatus(sweep);
  assert.deepEqual(status.categories.parked, { before: 1, after: 0 });
  assert.deepEqual(status.categories.stalled, { before: 0, after: 1 });
});

test('formatStatus rejects null/undefined and non-objects', () => {
  assert.throws(() => formatStatus(null), /sweep result object/);
  assert.throws(() => formatStatus(undefined), /sweep result object/);
  assert.throws(() => formatStatus('x'), /sweep result object/);
});

test('writeStatus + readStatus round-trip preserves the status', () => {
  const dir = tmpDir();
  try {
    const status = {
      timestamp: '2026-01-01T00:00:00.000Z',
      categories: { parked: { before: 5, after: 2 } },
      unclassified: { count: 1, ids: ['T-9'] },
    };
    const outPath = path.join(dir, 'ceo-status.json');
    writeStatus(status, outPath);
    const read = readStatus(outPath);
    assert.deepEqual(read, status);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeStatus creates parent directories when they are missing', () => {
  const dir = tmpDir();
  try {
    const deep = path.join(dir, 'a', 'b', 'c');
    const outPath = path.join(deep, 'ceo-status.json');
    writeStatus({ timestamp: '2026-01-01T00:00:00.000Z', categories: {}, unclassified: { count: 0, ids: [] } }, outPath);
    assert.ok(fs.existsSync(outPath));
    const read = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.deepEqual(read.categories, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readStatus returns null when the file does not exist', () => {
  const dir = tmpDir();
  try {
    const missing = path.join(dir, 'never-writes-here.json');
    assert.equal(readStatus(missing), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeStatus rejects null status and missing path', () => {
  assert.throws(() => writeStatus(null, '/tmp/x.json'), /non-null status/);
  assert.throws(() => writeStatus({}, ''), /outputPath string/);
  assert.throws(() => writeStatus({}, undefined), /outputPath string/);
});

test('readStatus rejects missing path argument', () => {
  assert.throws(() => readStatus(''), /outputPath string/);
  assert.throws(() => readStatus(undefined), /outputPath string/);
});

test('CEO status CLI writes ceo-status.json in the pipeline dir', async () => {
  const { execFile } = require('node:child_process');
  const dir = tmpDir();
  try {
    const queue = path.join(dir, 'queue', 'blocked');
    fs.mkdirSync(queue, { recursive: true });
    fs.writeFileSync(path.join(queue, 'T-1.json'), JSON.stringify({ blockedReason: 'blocked alpha' }));
    fs.writeFileSync(path.join(queue, 'T-2.json'), JSON.stringify({ blockedReason: 'blocked alpha' }));
    fs.writeFileSync(path.join(queue, 'T-3.json'), JSON.stringify({ blockedReason: 'parked' }));
    fs.writeFileSync(path.join(queue, 'BAD.json'), '{not json');

    await new Promise((resolve, reject) => {
      execFile('node', ['src/chain-custody-legacy-sweep.js', dir], (err, stdout, stderr) => {
        if (err) { reject(new Error(`CLI failed: ${stderr}`)); return; }
        resolve(stdout);
      });
    });

    const statusPath = path.join(dir, 'ceo-status.json');
    assert.ok(fs.existsSync(statusPath), 'ceo-status.json should exist after a sweep CLI run');
    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(typeof status.timestamp, 'string');
    assert.ok(status.categories.blocked);
    assert.ok(status.categories.parked);
    assert.equal(status.unclassified.count, 1);
    assert.deepEqual(status.unclassified.ids, ['BAD']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
