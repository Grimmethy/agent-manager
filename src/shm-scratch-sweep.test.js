'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { shmSweep, KEEP_LIST, DAY_MS } = require('./shm-scratch-sweep');

const NOW = 1_800_000_000_000;
const OWNER_UID = process.getuid();

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shm-sweep-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function file(root, name) {
  const p = path.join(root, name);
  fs.writeFileSync(p, 'x');
  return p;
}

function setMtime(p, ms) {
  fs.utimesSync(p, new Date(ms), new Date(ms));
}

function names(result) {
  return result.entries.map((e) => path.basename(e.path));
}

test('old entries are candidates, new entries are skipped', (t) => {
  const root = makeRoot(t);
  setMtime(file(root, 'old-file'), NOW - 2 * DAY_MS);
  setMtime(file(root, 'new-file'), NOW - 1000);
  const dir = path.join(root, 'old-dir');
  fs.mkdirSync(dir);
  setMtime(dir, NOW - 2 * DAY_MS);

  const result = shmSweep({ root, now: NOW, uid: OWNER_UID });
  assert.deepEqual(names(result), ['old-dir', 'old-file']);
  assert.deepEqual(result.removed, []);
});

test('keep-listed names are skipped even when old', (t) => {
  const root = makeRoot(t);
  setMtime(file(root, 'agent-manager-queue-cache'), NOW - 2 * DAY_MS);
  const stamps = path.join(root, 'agent-manager-fetch-stamps');
  fs.mkdirSync(stamps);
  setMtime(stamps, NOW - 2 * DAY_MS);
  setMtime(file(root, 'other-old'), NOW - 2 * DAY_MS);

  const result = shmSweep({ root, now: NOW, uid: OWNER_UID });
  assert.deepEqual(names(result), ['other-old']);
  assert.deepEqual(result.removed, []);
});

test('symlinks are skipped even when the link itself is old', (t) => {
  const root = makeRoot(t);
  const target = file(root, 'target-old');
  setMtime(target, NOW - 2 * DAY_MS);
  const link = path.join(root, 'link-old');
  fs.symlinkSync(target, link);
  fs.lutimesSync(link, new Date(NOW - 2 * DAY_MS), new Date(NOW - 2 * DAY_MS));

  const result = shmSweep({ root, now: NOW, uid: OWNER_UID });
  assert.deepEqual(names(result), ['target-old']);
  assert.deepEqual(result.removed, []);
});

test('entries owned by another uid are skipped', (t) => {
  const root = makeRoot(t);
  setMtime(file(root, 'old-file'), NOW - 2 * DAY_MS);

  const result = shmSweep({ root, now: NOW, uid: OWNER_UID + 1 });
  assert.deepEqual(names(result), []);
  assert.deepEqual(result.removed, []);
});

test('boundary: exactly 24h old is skipped, one ms older is a candidate', (t) => {
  const root = makeRoot(t);
  setMtime(file(root, 'exact-day'), NOW - DAY_MS);
  setMtime(file(root, 'just-over'), NOW - DAY_MS - 1);

  const result = shmSweep({ root, now: NOW, uid: OWNER_UID });
  assert.deepEqual(names(result), ['just-over']);
  assert.deepEqual(result.removed, []);
});

test('a passed keepList replaces the default instead of merging', (t) => {
  const root = makeRoot(t);
  setMtime(file(root, 'agent-manager-queue-cache'), NOW - 2 * DAY_MS);
  setMtime(file(root, 'old-file'), NOW - 2 * DAY_MS);

  const result = shmSweep({ root, now: NOW, uid: OWNER_UID, keepList: ['old-file'] });
  assert.deepEqual(names(result), ['agent-manager-queue-cache']);
  assert.deepEqual(result.removed, []);
});

test('default keepList is KEEP_LIST and holds both keep-list names', (t) => {
  assert.ok(Object.isFrozen(KEEP_LIST));
  assert.ok(KEEP_LIST.includes('agent-manager-queue-cache'));
  assert.ok(KEEP_LIST.includes('agent-manager-fetch-stamps'));

  const root = makeRoot(t);
  setMtime(file(root, 'agent-manager-fetch-stamps'), NOW - 2 * DAY_MS);
  const result = shmSweep({ root, now: NOW, uid: OWNER_UID });
  assert.deepEqual(names(result), []);
});

test('entry shape is {path, mtime, size} with numeric mtime', (t) => {
  const root = makeRoot(t);
  const p = file(root, 'shaped');
  setMtime(p, NOW - 2 * DAY_MS);

  const result = shmSweep({ root, now: NOW, uid: OWNER_UID });
  assert.equal(result.entries.length, 1);
  const e = result.entries[0];
  assert.equal(e.path, p);
  assert.equal(typeof e.mtime, 'number');
  assert.equal(e.size, 1);
  assert.deepEqual(result.removed, []);
});
