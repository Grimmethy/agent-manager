'use strict';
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
