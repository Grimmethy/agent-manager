'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanTaskHeaders } = require('../src/task-anywhere.js');

function tmpQueue() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'task-anywhere-scan-test-'));
}

function writeTask(dir, id, extra = {}) {
  const data = { id, title: `Title of ${id}`, status: 'pending', ...extra };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(data, null, 2));
}

test('scanTaskHeaders returns tasks and the full result shape', () => {
  const dir = tmpQueue();
  writeTask(dir, 'HUB0001');
  writeTask(dir, 'HUB0002');
  const r = scanTaskHeaders(dir, { deadlineMs: 60000 });
  assert.equal(r.tasks.length, 2);
  assert.equal(r.scanned, 2);
  assert.equal(r.skipped, 0);
  assert.equal(r.truncated, false);
  assert.equal(typeof r.elapsed_ms, 'number');
  const ids = r.tasks.map((t) => t.id).sort();
  assert.deepEqual(ids, ['HUB0001', 'HUB0002']);
});

test('a malformed file is counted in skipped and valid siblings still appear', () => {
  const dir = tmpQueue();
  fs.writeFileSync(path.join(dir, 'BROKEN.json'), '{ "id": "BROKEN", "title": ');
  writeTask(dir, 'HUB0003');
  const r = scanTaskHeaders(dir, { deadlineMs: 60000 });
  assert.equal(r.skipped, 1);
  assert.equal(r.scanned, 2);
  assert.deepEqual(r.tasks.map((t) => t.id), ['HUB0003']);
});

test('a deadline that has already passed sets truncated and reads nothing', () => {
  const dir = tmpQueue();
  writeTask(dir, 'HUB0004');
  writeTask(dir, 'HUB0005');
  const r = scanTaskHeaders(dir, { deadlineMs: -1 });
  assert.equal(r.truncated, true);
  assert.ok(r.tasks.length < 2);
  assert.equal(typeof r.elapsed_ms, 'number');
});

test('a task with a body far larger than the header window still returns its header fields', () => {
  const dir = tmpQueue();
  writeTask(dir, 'HUB0006', { body: 'x'.repeat(200000), notes: ['a', 'b'] });
  const r = scanTaskHeaders(dir, { deadlineMs: 60000 });
  assert.equal(r.tasks.length, 1);
  assert.equal(r.tasks[0].id, 'HUB0006');
  assert.equal(r.tasks[0].title, 'Title of HUB0006');
  assert.equal(r.tasks[0].status, 'pending');
  assert.equal(r.tasks[0].body, undefined);
});

test('a missing queue directory returns an empty result without throwing', () => {
  const dir = path.join(tmpQueue(), 'does-not-exist');
  const r = scanTaskHeaders(dir, { deadlineMs: 60000 });
  assert.deepEqual(r.tasks, []);
  assert.equal(r.scanned, 0);
  assert.equal(r.skipped, 0);
  assert.equal(r.truncated, false);
});

test('a file that does not start with a JSON object is counted in skipped', () => {
  const dir = tmpQueue();
  fs.writeFileSync(path.join(dir, 'NOTOBJ.json'), '[1, 2, 3]');
  writeTask(dir, 'HUB0007');
  const r = scanTaskHeaders(dir, { deadlineMs: 60000 });
  assert.equal(r.skipped, 1);
  assert.equal(r.scanned, 2);
  assert.deepEqual(r.tasks.map((t) => t.id), ['HUB0007']);
});

test('a header value cut mid-number at the window edge is not returned', () => {
  const dir = tmpQueue();
  const head = '{\n  "id": "HUB0008",\n  "pad": "';
  const cut = '",\n  "seq": 12';
  const k = 4096 - head.length - cut.length;
  fs.writeFileSync(path.join(dir, 'HUB0008.json'), head + 'x'.repeat(k) + '",\n  "seq": 1234567\n}\n');
  const r = scanTaskHeaders(dir, { deadlineMs: 60000 });
  assert.equal(r.tasks.length, 1);
  assert.equal(r.tasks[0].id, 'HUB0008');
  assert.equal(r.tasks[0].seq, undefined);
});

test('a task file that cannot be opened is counted in skipped', () => {
  const dir = tmpQueue();
  writeTask(dir, 'HUB0009');
  const realOpen = fs.openSync;
  fs.openSync = (p, ...rest) => {
    if (String(p).endsWith('HUB0009.json')) throw new Error('EACCES: simulated');
    return realOpen(p, ...rest);
  };
  try {
    const r = scanTaskHeaders(dir, { deadlineMs: 60000 });
    assert.equal(r.skipped, 1);
    assert.equal(r.scanned, 1);
    assert.deepEqual(r.tasks, []);
  } finally {
    fs.openSync = realOpen;
  }
});
