'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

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

// --- CLI wrapper + ledger ---
// The CLI uses the real clock, so mtimes here are relative to Date.now(), not NOW.

const { spawnSync } = require('child_process');
const CLI = path.join(__dirname, '..', 'scripts', 'shm-scratch-sweep.js');

function runCli(t, root, args = []) {
  const ledger = path.join(makeRoot(t), 'nested', 'shm-sweep-ledger.jsonl');
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_MANAGER_SHM_ROOT: root, AGENT_MANAGER_SHM_LEDGER: ledger, AGENT_MANAGER_SCRATCH_ROOTS: '', AGENT_MANAGER_PROJECTS_PATH: '/nonexistent/projects.json' },
  });
  return { res, ledger };
}

function readLedger(ledger) {
  return fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('CLI --dry-run appends one ledger line with removed 0 and removes nothing', (t) => {
  const root = makeRoot(t);
  const realNow = Date.now();
  setMtime(file(root, 'old-file'), realNow - 2 * DAY_MS);

  const { res, ledger } = runCli(t, root, ['--dry-run']);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(root, 'old-file')));

  const lines = readLedger(ledger);
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['errorCount', 'errors', 'inodesAfter', 'inodesBefore', 'removed', 'roots', 'timestamp']);
  assert.equal(lines[0].removed, 0);
  assert.deepEqual(lines[0].errors, []);
  assert.equal(typeof lines[0].timestamp, 'string');
});

test('CLI sweep removes only owned, old, non-keep, non-symlink entries and logs the count', (t) => {
  const root = makeRoot(t);
  const realNow = Date.now();
  const old = realNow - 2 * DAY_MS;

  setMtime(file(root, 'old-file'), old);
  const dir = path.join(root, 'old-dir');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'inner'), 'x');
  setMtime(dir, old);
  setMtime(file(root, 'agent-manager-queue-cache'), old);
  const stamps = path.join(root, 'agent-manager-fetch-stamps');
  fs.mkdirSync(stamps);
  setMtime(stamps, old);
  setMtime(file(root, 'new-file'), realNow - 1000);

  // Symlink target lives outside the sweep root so the only thing that could touch it is the link.
  const outside = makeRoot(t);
  const target = file(outside, 'target');
  setMtime(target, old);
  const link = path.join(root, 'link-old');
  fs.symlinkSync(target, link);

  const { res, ledger } = runCli(t, root);
  assert.equal(res.status, 0, res.stderr);

  assert.ok(!fs.existsSync(path.join(root, 'old-file')));
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(path.join(root, 'agent-manager-queue-cache')));
  assert.ok(fs.existsSync(stamps));
  assert.ok(fs.existsSync(path.join(root, 'new-file')));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.ok(fs.existsSync(target));

  const lines = readLedger(ledger);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].removed, 2);
  assert.deepEqual(lines[0].errors, []);
});
