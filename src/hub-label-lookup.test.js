'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test, mock, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { findHubByLabel } = require('./hub-label-lookup');
const { QUEUE_STATES } = require('./task-anywhere');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-label-lookup-'));
const queueDir = path.join(root, 'queue');
const dirs = ['adhoc'].concat(QUEUE_STATES);
for (const d of dirs) fs.mkdirSync(path.join(queueDir, d), { recursive: true });
for (let i = 0; i < 5000; i++) {
  fs.writeFileSync(path.join(queueDir, dirs[i % dirs.length], `task-${i}.json`), '{}');
}
fs.writeFileSync(path.join(queueDir, 'blocked', 'HUB0484-01-target.json'), '{}');
fs.writeFileSync(path.join(queueDir, 'adhoc', 'HUB04840-01-near.json'), '{}');
fs.writeFileSync(path.join(queueDir, 'review', 'HUB048-01-near.json'), '{}');

after(() => {
  mock.restoreAll();
  fs.rmSync(root, { recursive: true, force: true });
});

test('finds HUB0484 by filename only, fast, with zero file-body reads', () => {
  const readSpies = ['readFileSync', 'readFile', 'openSync', 'readSync', 'createReadStream']
    .map((m) => mock.method(fs, m));
  const t0 = performance.now();
  const found = findHubByLabel(root, 'HUB0484');
  const elapsed = performance.now() - t0;
  assert.deepStrictEqual(found, [path.join(queueDir, 'blocked')]);
  assert.ok(elapsed < 1000, `lookup took ${elapsed} ms`);
  readSpies.forEach((s, i) => {
    assert.strictEqual(s.mock.callCount(), 0, `read spy #${i} was called`);
  });
});

test('returns [] when no file carries the label', () => {
  assert.deepStrictEqual(findHubByLabel(root, 'HUB9999'), []);
});

test('rejects a malformed label', () => {
  assert.throws(() => findHubByLabel(root, 'HUB48'), TypeError);
});
