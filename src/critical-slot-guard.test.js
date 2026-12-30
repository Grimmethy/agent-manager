// Run: node --test src/critical-slot-guard.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertExplicitSlotDir, logSlotChange } = require('./critical-slot-guard.js');

const LOG_PARTS = ['instances', 'critical-slot-changes.log'];

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'slot-guard-'));
}

function readLines(dir) {
  const text = fs.readFileSync(path.join(dir, ...LOG_PARTS), 'utf8');
  return text.split('\n').filter((l) => l.length > 0);
}

test('assertExplicitSlotDir throws on a missing dir under node --test', () => {
  assert.throws(() => assertExplicitSlotDir(undefined), /dir/);
  assert.throws(() => assertExplicitSlotDir(''), /dir/);
});

test('assertExplicitSlotDir does not throw for an explicit dir', () => {
  assert.doesNotThrow(() => assertExplicitSlotDir(tmpDir()));
});

test('logSlotChange writes one line with pid, prevId, newId and setBy', () => {
  const dir = tmpDir();
  logSlotChange(dir, { pid: 4242, prevId: 'task-a', newId: 'task-b', setBy: 'unit-test' });
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.pid, 4242);
  assert.equal(rec.prevId, 'task-a');
  assert.equal(rec.newId, 'task-b');
  assert.equal(rec.setBy, 'unit-test');
});

test('two calls produce two lines', () => {
  const dir = tmpDir();
  logSlotChange(dir, { pid: 1, prevId: 'a', newId: 'b', setBy: 'x' });
  logSlotChange(dir, { pid: 2, prevId: 'b', newId: 'c', setBy: 'y' });
  const lines = readLines(dir);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).pid, 2);
});

test('carries no task-text field', () => {
  const dir = tmpDir();
  logSlotChange(dir, { pid: 7, prevId: 'a', newId: 'b', setBy: 'x' });
  const rec = JSON.parse(readLines(dir)[0]);
  assert.deepEqual(Object.keys(rec).sort(), ['at', 'newId', 'pid', 'prevId', 'setBy']);
});

test('does not swallow write errors', () => {
  // A regular file used as the dir makes mkdir of <dir>/instances fail with ENOTDIR.
  const base = tmpDir();
  const notADir = path.join(base, 'plain-file');
  fs.writeFileSync(notADir, 'x');
  assert.throws(() => logSlotChange(notADir, { pid: 1, prevId: 'a', newId: 'b', setBy: 'x' }));
});
