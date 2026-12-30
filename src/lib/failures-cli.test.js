'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./failures-cli');
const { CATEGORIES } = require('./failure-reader');

const tmpMarks = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'failures-cli-')), 'marks.json');
const CAUSE = CATEGORIES[0][0];

test('read mode calls readFailures with exactly { days: 7 } and prints rows and resolved', async () => {
  const calls = [];
  const fakeRows = [{ cause: CAUSE, failureCount: 2 }];
  const marksPath = tmpMarks();
  const mark = { resolvedAt: '2026-12-01T00:00:00.000Z', note: 'n' };
  fs.writeFileSync(marksPath, JSON.stringify({ [CAUSE]: mark }));
  const res = await run([], { readFailures: async (opts) => { calls.push(opts); return fakeRows; }, marksPath });
  assert.deepEqual(calls, [{ days: 7 }]);
  assert.equal(res.exitCode, 0);
  assert.deepEqual(JSON.parse(res.stdout), { rows: fakeRows, resolved: { [CAUSE]: mark } });
});

test('read mode passes only the days key to readFailures', async () => {
  let seen;
  await run(['--days', '3'], { readFailures: async (opts) => { seen = opts; return []; }, marksPath: tmpMarks() });
  assert.deepEqual(Object.keys(seen), ['days']);
  assert.equal(seen.days, 3);
});

test('write mode records the mark from stdin JSON', async () => {
  const marksPath = tmpMarks();
  const res = await run(['--write-mark', CAUSE], { readInput: async () => JSON.stringify({ note: 'fixed', fixTaskId: 'HUB0007' }), marksPath });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(JSON.parse(res.stdout), { ok: true });
  const saved = JSON.parse(fs.readFileSync(marksPath, 'utf8'));
  assert.equal(saved[CAUSE].fixTaskId, 'HUB0007');
});

test('write mode with an unknown cause exits 2 and writes nothing', async () => {
  const marksPath = tmpMarks();
  const res = await run(['--write-mark', 'no-such-cause'], { readInput: async () => '{"note":"x"}', marksPath });
  assert.equal(res.exitCode, 2);
  assert.match(JSON.parse(res.stdout).error, /unknown failure cause/);
  assert.equal(fs.existsSync(marksPath), false);
});

test('write mode with bad stdin exits 2', async () => {
  const res = await run(['--write-mark', CAUSE], { readInput: async () => '{not json', marksPath: tmpMarks() });
  assert.equal(res.exitCode, 2);
});

test('--refresh is parsed and writes cache with computedAt, rows, resolved', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'failures-cache-'));
  const cachePath = path.join(tmpDir, 'failures-cache.json');
  const lockPath = path.join(tmpDir, 'failures-cache.lock');
  const fakeRows = [{ cause: CAUSE, failureCount: 2 }];
  const fixedDate = new Date('2026-12-01T00:00:00.000Z');
  const res = await run(['--refresh', '--lock', lockPath], {
    readFailures: async () => fakeRows,
    marksPath: tmpMarks(),
    cachePath,
    clock: () => fixedDate
  });
  assert.equal(res.exitCode, 0);
  const written = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(written.computedAt, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(written.rows, fakeRows);
  assert.ok(written.resolved);
  assert.equal(fs.existsSync(lockPath), false, 'lock file should be removed after refresh');
});

test('--lock file is removed even when readFailures throws', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'failures-cache-'));
  const cachePath = path.join(tmpDir, 'failures-cache.json');
  const lockPath = path.join(tmpDir, 'failures-cache.lock');
  const res = await run(['--refresh', '--lock', lockPath], {
    readFailures: async () => { throw new Error('boom'); },
    marksPath: tmpMarks(),
    cachePath
  });
  assert.equal(res.exitCode, 1);
  assert.equal(fs.existsSync(lockPath), false, 'lock file should be removed even on error');
});

test('read mode prints grillModels when the reader returns a report (FF-3)', async () => {
  const report = { rows: [{ cause: CAUSE, failureCount: 1, grillModels: { 'local/ornith:35b': 1 } }], grillModels: [{ model: 'local/ornith:35b', pieces: 1 }] };
  const res = await run([], { readFailures: async () => report, marksPath: tmpMarks() });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(JSON.parse(res.stdout), { rows: report.rows, resolved: {}, grillModels: report.grillModels });
});

test('--refresh writes grillModels into the cache when the reader returns a report (FF-3)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failures-cli-'));
  const cachePath = path.join(dir, 'cache.json');
  const report = { rows: [], grillModels: [{ model: 'none', pieces: 2 }] };
  const res = await run(['--refresh', '--lock', path.join(dir, 'lock')], { readFailures: async () => report, marksPath: tmpMarks(), cachePath, clock: () => 0 });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')).grillModels, report.grillModels);
});

test('--drafting-model prints the report for --from and --to and passes only those to the reader (FF-5)', async () => {
  const seen = [];
  const report = { from: '2026-12-10', to: '2026-12-12', models: [{ model: 'Haiku', pieces: 2 }], turnsSource: 'model-stats.db', turnsError: null };
  const res = await run(['--drafting-model', '--from', '2026-12-10', '--to', '2026-12-12'], { readDrafting: async (o) => { seen.push(o); return report; }, clock: () => 0 });
  assert.deepEqual(seen, [{ from: '2026-12-10', to: '2026-12-12' }]);
  assert.equal(res.exitCode, 0);
  assert.deepEqual(JSON.parse(res.stdout), { computedAt: '1970-01-01T00:00:00.000Z', ...report });
});

test('--drafting-model with --cache writes the body, removes the lock, and an invalid date exits 2 with the reason in the cache too (FF-5)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failures-cli-'));
  const cache = path.join(dir, 'drafting.json');
  const lock = path.join(dir, 'drafting.lock');
  const ok = await run(['--drafting-model', '--cache', cache, '--lock', lock], { readDrafting: async () => ({ models: [] }), clock: () => 0 });
  assert.equal(ok.exitCode, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, 'utf8')), { computedAt: '1970-01-01T00:00:00.000Z', models: [] });
  assert.ok(!fs.existsSync(lock), 'the lock is removed');
  const bad = await run(['--drafting-model', '--from', 'nope', '--cache', cache, '--lock', lock], { readDrafting: async () => { throw new Error("invalid from date 'nope' (use YYYY-MM-DD)"); }, clock: () => 0 });
  assert.equal(bad.exitCode, 2);
  assert.match(JSON.parse(fs.readFileSync(cache, 'utf8')).error, /invalid from date/);
  assert.ok(!fs.existsSync(lock));
  const boom = await run(['--drafting-model'], { readDrafting: async () => { throw new Error('disk gone'); } });
  assert.equal(boom.exitCode, 1);
});
