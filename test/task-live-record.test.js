'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { liveRecordFor, RANK } = require('../src/task-live-record.js');

function makeQueue() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'live-record-'));
}

function put(queueRoot, relDir, taskId) {
  const dir = path.join(queueRoot, relDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${taskId}.json`), '{}');
}

test('RANK orders approved above review, drafting, pending, adhoc', () => {
  assert.ok(RANK.approved > RANK.review);
  assert.ok(RANK.review > RANK.drafting);
  assert.ok(RANK.drafting > RANK.pending);
  assert.ok(RANK.pending > RANK.adhoc);
});

test('an id in both approved and drafting returns status approved', () => {
  const queueRoot = makeQueue();
  put(queueRoot, 'drafting/lane-a', 'T1');
  put(queueRoot, 'approved', 'T1');
  const hit = liveRecordFor('T1', { queueRoot });
  assert.equal(hit.status, 'approved');
  assert.equal(hit.folder, path.join(queueRoot, 'approved'));
  assert.equal(hit.path, path.join(queueRoot, 'approved', 'T1.json'));
});

test('an id only in a drafting lane returns status drafting', () => {
  const queueRoot = makeQueue();
  put(queueRoot, 'drafting/lane-b', 'T2');
  const hit = liveRecordFor('T2', { queueRoot });
  assert.equal(hit.status, 'drafting');
  assert.equal(hit.folder, path.join(queueRoot, 'drafting', 'lane-b'));
});

test('an id in no folder returns null', () => {
  const queueRoot = makeQueue();
  put(queueRoot, 'pending', 'OTHER');
  assert.equal(liveRecordFor('MISSING', { queueRoot }), null);
});

test('a missing status folder counts as no hit', () => {
  const queueRoot = makeQueue();
  assert.equal(liveRecordFor('ANY', { queueRoot }), null);
});

test('an unreadable status folder throws instead of returning null', () => {
  const queueRoot = makeQueue();
  // A regular file where the approved folder should be: readdir fails with ENOTDIR,
  // which is not ENOENT, so it must surface as an error.
  fs.writeFileSync(path.join(queueRoot, 'approved'), 'not a directory');
  assert.throws(() => liveRecordFor('T3', { queueRoot }));
});
