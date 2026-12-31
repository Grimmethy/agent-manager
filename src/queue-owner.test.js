'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { move, update, fingerprint, find, withTaskMoveLock } = require('./queue-owner');
const { acquire, release, taskMoveLockKey } = require('./single-flight-lock');
const { spawn } = require('child_process');

test('a nested call to the real writeTask inside withTaskMoveLock completes without deadlock', () => {
  const p = mkPipeline();
  const prev = process.env.AGENT_MANAGER_PIPELINE_DIR;
  const prevRepo = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_PIPELINE_DIR = p;
  process.env.AGENT_MANAGER_REPO_ROOT = p;
  try {
    const { writeTask } = require('./task-sources.js');
    const file = withTaskMoveLock(p, 'T33', () => writeTask({ id: 'T33', title: 'nested', source: 'adhoc' }));
    assert.ok(fs.existsSync(file), `writeTask must persist the record, wrote to ${file}`);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR;
    else process.env.AGENT_MANAGER_PIPELINE_DIR = prev;
    if (prevRepo === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT;
    else process.env.AGENT_MANAGER_REPO_ROOT = prevRepo;
  }
});

test('withTaskMoveLock returns the value of fn and releases the move lock', () => {
  const p = mkPipeline();
  const r = withTaskMoveLock(p, 'T30', () => 42);
  assert.equal(r, 42);
  // a direct acquire on the same dir and key succeeds only if the lock was released
  const h = acquire(path.join(p, 'instances'), taskMoveLockKey('T30'), { skipPriorityBackoff: true });
  release(h);
});

test('withTaskMoveLock rethrows an error from fn and still releases the move lock', () => {
  const p = mkPipeline();
  assert.throws(() => withTaskMoveLock(p, 'T31', () => { throw new Error('boom'); }), /boom/);
  const h = acquire(path.join(p, 'instances'), taskMoveLockKey('T31'), { skipPriorityBackoff: true });
  release(h);
});

test('withTaskMoveLock throws and never runs fn while another process holds move.<id>', async () => {
  const p = mkPipeline();
  const instances = path.join(p, 'instances');
  fs.mkdirSync(instances, { recursive: true });
  const child = spawn(process.execPath, ['-e', [
    "const m = require(process.env.LOCK_MODULE);",
    "m.acquire(process.env.LOCK_DIR, m.taskMoveLockKey('T32'), { skipPriorityBackoff: true });",
    "process.stdout.write('READY\\n');",
    'setInterval(() => {}, 1000);',
  ].join('\n')], {
    env: { ...process.env, LOCK_MODULE: path.join(__dirname, 'single-flight-lock.js'), LOCK_DIR: instances },
  });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { if (String(d).includes('READY')) resolve(); });
      child.on('exit', (code) => reject(new Error(`holder exited ${code}`)));
    });
    const prevTimeout = process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
    process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = '1';
    let ran = false;
    try {
      assert.throws(() => withTaskMoveLock(p, 'T32', () => { ran = true; }));
    } finally {
      if (prevTimeout === undefined) delete process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
      else process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = prevTimeout;
    }
    assert.equal(ran, false, 'fn must not run when the move lock cannot be taken');
  } finally {
    child.kill();
  }
});

const roots = [];
after(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

function mkPipeline() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-owner-test-'));
  roots.push(d);
  return d;
}
function fileAt(p, state, taskId) {
  return path.join(p, 'queue', state, `${taskId}.json`);
}
function put(p, state, taskId, obj) {
  fs.mkdirSync(path.join(p, 'queue', state), { recursive: true });
  fs.writeFileSync(fileAt(p, state, taskId), JSON.stringify(obj));
}
function readJson(f) {
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
function countCopies(p, taskId) {
  const q = path.join(p, 'queue');
  let n = 0;
  for (const st of fs.readdirSync(q)) {
    if (fs.existsSync(fileAt(p, st, taskId))) n++;
  }
  return n;
}

test('update with the record present rewrites content at the same path', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T20', { taskId: 'T20', title: 'a' });
  const r = update('T20', { title: 'b' }, { pipelineDir: p });
  assert.equal(r.updated, true);
  assert.equal(readJson(fileAt(p, 'pending', 'T20')).title, 'b');
  assert.equal(countCopies(p, 'T20'), 1);
});

test('update writes nothing when the move lock cannot be taken', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T21', { taskId: 'T21', title: 'a' });
  const blocker = path.join(p, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const prev = process.env.AGENT_MANAGER_INSTANCES_DIR;
  process.env.AGENT_MANAGER_INSTANCES_DIR = blocker;
  try {
    const r = update('T21', { title: 'b' }, { pipelineDir: p });
    assert.equal(r.updated, false);
    assert.equal(readJson(fileAt(p, 'pending', 'T21')).title, 'a');
    assert.equal(countCopies(p, 'T21'), 1);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR;
    else process.env.AGENT_MANAGER_INSTANCES_DIR = prev;
  }
});

test('update writes nothing while another process holds the move lock', async () => {
  const p = mkPipeline();
  put(p, 'pending', 'T22', { taskId: 'T22', title: 'a' });
  const instances = path.join(p, 'instances');
  fs.mkdirSync(instances, { recursive: true });
  const { spawn } = require('child_process');
  // A separate process takes the real move.T22 lock and keeps it; flock is per open file description.
  const child = spawn(process.execPath, ['-e', [
    "const m = require(process.env.LOCK_MODULE);",
    "m.acquire(process.env.LOCK_DIR, m.taskMoveLockKey('T22'), { skipPriorityBackoff: true });",
    "process.stdout.write('READY\\n');",
    'setInterval(() => {}, 1000);',
  ].join('\n')], {
    env: { ...process.env, LOCK_MODULE: path.join(__dirname, 'single-flight-lock.js'), LOCK_DIR: instances },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const prevDir = process.env.AGENT_MANAGER_INSTANCES_DIR;
  const prevTimeout = process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
  try {
    await new Promise((resolve, reject) => {
      child.stdout.once('data', (d) => (String(d).includes('READY') ? resolve() : reject(new Error(String(d)))));
      child.once('exit', (code) => reject(new Error('child exited ' + code)));
    });
    process.env.AGENT_MANAGER_INSTANCES_DIR = instances;
    process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = '1';
    const r = update('T22', { title: 'b' }, { pipelineDir: p });
    assert.equal(r.updated, false);
    assert.equal(readJson(fileAt(p, 'pending', 'T22')).title, 'a');
    assert.equal(countCopies(p, 'T22'), 1);
  } finally {
    child.kill();
    if (prevDir === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR;
    else process.env.AGENT_MANAGER_INSTANCES_DIR = prevDir;
    if (prevTimeout === undefined) delete process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS;
    else process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS = prevTimeout;
  }
});

test('update does not recreate a record removed after it was found', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T23', { taskId: 'T23', title: 'a' });
  const file = fileAt(p, 'pending', 'T23');
  const realExists = fs.existsSync;
  let removed = false;
  // Remove the record between find() and the existence check inside replaceExisting.
  fs.existsSync = (f) => {
    if (!removed && path.resolve(String(f)) === path.resolve(file)) {
      removed = true;
      fs.rmSync(file, { force: true });
    }
    return realExists(f);
  };
  let r;
  try {
    r = update('T23', { title: 'b' }, { pipelineDir: p });
  } finally {
    fs.existsSync = realExists;
  }
  assert.equal(removed, true);
  assert.equal(r.updated, false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(countCopies(p, 'T23'), 0);
});

test('record moved by another writer is not recreated at its old path', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T1', { taskId: 'T1', title: 'a' });
  fs.mkdirSync(path.join(p, 'queue', 'approved'), { recursive: true });
  fs.renameSync(fileAt(p, 'pending', 'T1'), fileAt(p, 'approved', 'T1'));
  const r = update('T1', { title: 'b' }, { pipelineDir: p, expectedState: 'pending' });
  assert.equal(r.updated, false);
  assert.equal(r.reason, 'moved-elsewhere');
  assert.equal(fs.existsSync(fileAt(p, 'pending', 'T1')), false);
  assert.equal(readJson(fileAt(p, 'approved', 'T1')).title, 'a');
});

test('moving a vanished record does not create it', () => {
  const p = mkPipeline();
  const r = move('NOPE', 'review', { pipelineDir: p });
  assert.equal(r.reason, 'gone');
  assert.equal(fs.existsSync(fileAt(p, 'review', 'NOPE')), false);
});

test('clash quarantines the incoming copy and records history on the existing record', () => {
  const p = mkPipeline();
  put(p, 'review', 'T1', { taskId: 'T1', title: 'incoming' });
  put(p, 'approved', 'T1', { taskId: 'OTHER', title: 'existing' });
  const r = move('T1', 'approved', { pipelineDir: p });
  assert.equal(r.reason, 'clash');
  assert.equal(fs.existsSync(fileAt(p, 'review', 'T1')), true);
  const q = path.join(p, 'queue', 'clash', 'T1.clash');
  assert.equal(r.quarantine, q);
  assert.equal(readJson(q).taskId, 'T1');
  const existing = readJson(fileAt(p, 'approved', 'T1'));
  assert.equal(existing.taskId, 'OTHER');
  assert.equal(existing.history.length, 1);
  assert.equal(existing.history[0].type, 'clash');
  assert.equal(existing.history[0].quarantine, q);
});

function readNotices(p) {
  const f = path.join(p, 'queue', 'loop-notices.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('a clash writes exactly one notice naming the id, the set-aside file and both folders, with no timer', () => {
  const p = mkPipeline();
  put(p, 'review', 'N1', { taskId: 'N1', title: 'incoming' });
  put(p, 'approved', 'N1', { taskId: 'OTHER', title: 'existing' });
  const r = move('N1', 'approved', { pipelineDir: p });
  assert.equal(r.reason, 'clash');
  assert.equal(r.noticeWritten, true);
  // read straight after move() returns: the notice comes from the set-aside event, not a poll
  const notices = readNotices(p);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].type, 'clash-set-aside');
  assert.equal(notices[0].taskId, 'N1');
  assert.equal(notices[0].quarantine, path.join(p, 'queue', 'clash', 'N1.clash'));
  assert.equal(notices[0].quarantine, r.quarantine);
  assert.equal(notices[0].from, 'review');
  assert.equal(notices[0].to, 'approved');
});

test('a second clash of the same id writes a second notice naming its own set-aside file', () => {
  const p = mkPipeline();
  put(p, 'review', 'N2', { taskId: 'N2', title: 'incoming' });
  put(p, 'approved', 'N2', { taskId: 'OTHER', title: 'existing' });
  const first = move('N2', 'approved', { pipelineDir: p });
  const second = move('N2', 'approved', { pipelineDir: p });
  assert.equal(first.reason, 'clash');
  assert.equal(second.reason, 'clash');
  const notices = readNotices(p);
  assert.equal(notices.length, 2);
  assert.notEqual(notices[0].quarantine, notices[1].quarantine);
  assert.equal(notices[1].quarantine, second.quarantine);
});

test('a raced move with identical content writes no notice', () => {
  const p = mkPipeline();
  const same = { taskId: 'N3', title: 'same' };
  put(p, 'review', 'N3', same);
  put(p, 'approved', 'N3', same);
  const r = move('N3', 'approved', { pipelineDir: p });
  assert.equal(r.reason, 'raced');
  assert.equal(readNotices(p).length, 0);
});

test('a failing notice write leaves the clash result and the .clash file in place', () => {
  const p = mkPipeline();
  put(p, 'review', 'N4', { taskId: 'N4', title: 'incoming' });
  put(p, 'approved', 'N4', { taskId: 'OTHER', title: 'existing' });
  // a directory where the notice file should be makes the append throw
  fs.mkdirSync(path.join(p, 'queue', 'loop-notices.jsonl'), { recursive: true });
  const r = move('N4', 'approved', { pipelineDir: p });
  assert.equal(r.reason, 'clash');
  assert.equal(r.noticeWritten, false);
  assert.equal(fs.existsSync(r.quarantine), true);
});

test('update sets lastOutcome and fingerprint ignores volatile fields', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T3', {
    taskId: 'T3', title: 'a', updatedAt: 't1', heartbeat: 1, claimedAt: 'c1', pinnedWorker: 'w1', history: [],
  });
  const expectedFp = fingerprint(readJson(fileAt(p, 'pending', 'T3')));
  update('T3', { updatedAt: 't2', heartbeat: 2, claimedAt: 'c2', pinnedWorker: 'w2' },
    { pipelineDir: p, outcome: 'approved', at: '2026-01-01T00:00:00.000Z' });
  const after = readJson(fileAt(p, 'pending', 'T3'));
  assert.equal(after.lastOutcome.outcome, 'approved');
  assert.equal(after.lastOutcome.at, '2026-01-01T00:00:00.000Z');
  assert.equal(after.lastOutcome.fingerprint, expectedFp);
  assert.equal(fingerprint({ ...after, updatedAt: 't9', heartbeat: 99, claimedAt: 'c9' }), after.lastOutcome.fingerprint);
});

test('racing moves end with exactly one record', () => {
  const p = mkPipeline();
  // Same record already placed at the destination by another writer.
  put(p, 'review', 'T4', { taskId: 'T4' });
  put(p, 'approved', 'T4', { taskId: 'T4' });
  const a = move('T4', 'approved', { pipelineDir: p });
  assert.equal(a.reason, 'raced');
  assert.equal(countCopies(p, 'T4'), 1);

  // Two sequential moves of the same record: the second finds it already in place.
  put(p, 'review', 'T5', { taskId: 'T5' });
  const b1 = move('T5', 'approved', { pipelineDir: p });
  const b2 = move('T5', 'approved', { pipelineDir: p });
  assert.equal(b1.moved, true);
  assert.equal(b2.reason, 'already-there');
  assert.equal(countCopies(p, 'T5'), 1);
});

test('move with opts.from moves only the copy in that state', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T6', { taskId: 'T6', title: 'stale' });
  put(p, 'review', 'T6', { taskId: 'T6', title: 'reviewed' });
  const r = move('T6', 'approved', { pipelineDir: p, from: 'review' });
  assert.equal(r.moved, true);
  assert.equal(r.from, 'review');
  assert.equal(fs.existsSync(fileAt(p, 'review', 'T6')), false);
  assert.equal(readJson(fileAt(p, 'pending', 'T6')).title, 'stale');
  assert.equal(readJson(fileAt(p, 'approved', 'T6')).title, 'reviewed');
});

test('move with opts.from and no copy in that state answers not-in-from and touches nothing', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T7', { taskId: 'T7', title: 'stale' });
  const r = move('T7', 'approved', { pipelineDir: p, from: 'review' });
  assert.equal(r.moved, false);
  assert.equal(r.reason, 'not-in-from');
  assert.equal(readJson(fileAt(p, 'pending', 'T7')).title, 'stale');
  assert.equal(fs.existsSync(fileAt(p, 'approved', 'T7')), false);
});

test('update with opts.from patches only the copy in that state', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T8', { taskId: 'T8', title: 'stale' });
  put(p, 'review', 'T8', { taskId: 'T8', title: 'reviewed' });
  const r = update('T8', { title: 'patched' }, { pipelineDir: p, from: 'review' });
  assert.equal(r.updated, true);
  assert.equal(readJson(fileAt(p, 'review', 'T8')).title, 'patched');
  assert.equal(readJson(fileAt(p, 'pending', 'T8')).title, 'stale');
});

test('update with opts.from and no copy in that state answers not-in-from and changes no file', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T9', { taskId: 'T9', title: 'stale' });
  const before = fs.readFileSync(fileAt(p, 'pending', 'T9'), 'utf8');
  const r = update('T9', { title: 'patched' }, { pipelineDir: p, from: 'review' });
  assert.equal(r.updated, false);
  assert.equal(r.reason, 'not-in-from');
  assert.equal(fs.readFileSync(fileAt(p, 'pending', 'T9'), 'utf8'), before);
  assert.equal(countCopies(p, 'T9'), 1);
});

test('same id, records differing only in history is a clash, not a duplicate: source is kept aside', () => {
  const p = mkPipeline();
  const incoming = { taskId: 'T5', title: 'a', history: [{ type: 'x' }] };
  put(p, 'review', 'T5', incoming);
  put(p, 'approved', 'T5', { taskId: 'T5', title: 'a', history: [] });
  const r = move('T5', 'approved', { pipelineDir: p });
  assert.equal(r.reason, 'clash');
  assert.equal(fs.existsSync(fileAt(p, 'review', 'T5')), true);
  assert.deepEqual(readJson(r.quarantine), incoming);
  const kept = readJson(fileAt(p, 'approved', 'T5'));
  assert.equal(kept.title, 'a');
  assert.equal(kept.history.length, 1);
  assert.equal(kept.history[0].type, 'clash');
  assert.equal(kept.history[0].quarantine, r.quarantine);
});

test('same id and identical content is still removed as a duplicate source', () => {
  const p = mkPipeline();
  put(p, 'review', 'T10', { taskId: 'T10', title: 'a' });
  put(p, 'approved', 'T10', { taskId: 'T10', title: 'a' });
  const r = move('T10', 'approved', { pipelineDir: p });
  assert.equal(r.reason, 'raced');
  assert.equal(fs.existsSync(fileAt(p, 'review', 'T10')), false);
  assert.equal(countCopies(p, 'T10'), 1);
});

test('clash history line does not recreate a record moved away during the history write', () => {
  const p = mkPipeline();
  put(p, 'review', 'X', { taskId: 'X', m: 1 });
  put(p, 'approved', 'X', { taskId: 'X', m: 2 });
  fs.mkdirSync(path.join(p, 'queue', 'done'), { recursive: true });
  const r = move('X', 'approved', {
    pipelineDir: p,
    beforeHistoryWrite: () => fs.renameSync(fileAt(p, 'approved', 'X'), fileAt(p, 'done', 'X')),
  });
  assert.equal(r.reason, 'clash');
  assert.equal(r.historyWritten, false);
  assert.equal(fs.existsSync(fileAt(p, 'approved', 'X')), false);
  assert.equal(fs.existsSync(fileAt(p, 'done', 'X')), true);
  assert.equal(fs.existsSync(fileAt(p, 'review', 'X')), true);
  assert.equal(fs.existsSync(r.quarantine), true);
  assert.equal(path.basename(r.quarantine), 'X.clash');
});

test('a normal clash history entry has stage clash and a detail naming the set-aside file', () => {
  const p = mkPipeline();
  put(p, 'review', 'Y', { taskId: 'Y', title: 'incoming' });
  put(p, 'approved', 'Y', { taskId: 'OTHER', title: 'existing' });
  const r = move('Y', 'approved', { pipelineDir: p });
  assert.equal(r.reason, 'clash');
  const entry = readJson(fileAt(p, 'approved', 'Y')).history[0];
  assert.equal(entry.stage, 'clash');
  assert.equal(typeof entry.detail, 'string');
  assert.ok(entry.detail.includes('Y.clash'));
});

test('update does not report success when the record vanishes before the write', () => {
  const p = mkPipeline();
  put(p, 'pending', 'T30', { taskId: 'T30', title: 'a' });
  const target = fileAt(p, 'pending', 'T30');
  const realExists = fs.existsSync;
  // Remove the record right after find() located it, just before replaceExisting checks it.
  fs.existsSync = function (f) {
    if (f === target && new Error().stack.includes('replaceExisting')) fs.rmSync(target, { force: true });
    return realExists.apply(this, arguments);
  };
  let r;
  try {
    r = update('T30', { title: 'b' }, { pipelineDir: p });
  } finally {
    fs.existsSync = realExists;
  }
  assert.equal(r.updated, false);
  assert.equal(fs.existsSync(target), false);
  assert.equal(countCopies(p, 'T30'), 0);
});

test('fingerprint ignores each volatile field but still reacts to content fields', () => {
  const base = { taskId: 'F1', title: 'a', status: 'x' };
  const fp = fingerprint(base);
  for (const key of ['history', 'updatedAt', 'heartbeat', 'pinnedWorker', 'lastOutcome']) {
    assert.equal(fingerprint({ ...base, [key]: 'changed' }), fp, `volatile key ${key} must be ignored`);
  }
  assert.notEqual(fingerprint({ ...base, title: 'b' }), fp);
});

test('fingerprint ignores claim and lease timestamps but keeps claim owner fields', () => {
  const base = { taskId: 'F2', title: 'a' };
  const fp = fingerprint(base);
  for (const key of ['claimedAt', 'leaseExpiresAt', 'claimUntil', 'lastClaimTime', 'leaseTimestamp']) {
    assert.equal(fingerprint({ ...base, [key]: 'c9' }), fp, `timestamp key ${key} must be ignored`);
  }
  for (const key of ['claimedBy', 'leaseholder']) {
    assert.notEqual(fingerprint({ ...base, [key]: 'w9' }), fp, `owner key ${key} must count`);
  }
});

test('fingerprint is independent of key order, nested or not, but depends on array order', () => {
  const a = { taskId: 'F3', meta: { x: 1, y: 2 }, list: [1, 2] };
  const b = { list: [1, 2], meta: { y: 2, x: 1 }, taskId: 'F3' };
  assert.equal(fingerprint(a), fingerprint(b));
  assert.notEqual(fingerprint({ ...a, list: [2, 1] }), fingerprint(a));
});

test('move and update reject an invalid taskId before touching the queue', () => {
  const p = mkPipeline();
  for (const bad of ['', '.', '..', 'a/b', 42, null]) {
    assert.throws(() => move(bad, 'approved', { pipelineDir: p }), /invalid taskId/);
    assert.throws(() => update(bad, { title: 'b' }, { pipelineDir: p }), /invalid taskId/);
  }
});

test('move and update require opts.pipelineDir', () => {
  assert.throws(() => move('T40', 'approved', {}), /pipelineDir is required/);
  assert.throws(() => update('T40', { title: 'b' }, undefined), /pipelineDir is required/);
});

test('find scans drafting lanes and derived, and prefers the newest archive month', () => {
  const p = mkPipeline();
  const lane = path.join(p, 'queue', 'drafting', 'worker-1');
  fs.mkdirSync(lane, { recursive: true });
  fs.writeFileSync(path.join(lane, 'F5.json'), JSON.stringify({ taskId: 'F5', src: 'lane' }));
  put(p, 'derived', 'F6', { taskId: 'F6', src: 'derived' });
  for (const m of ['2026-01', '2026-03']) {
    const dir = path.join(p, 'queue', 'done', '_archived', m);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'F7.json'), JSON.stringify({ taskId: 'F7', src: m }));
  }
  assert.equal(find('F5', { pipelineDir: p }).state, 'drafting');
  assert.equal(find('F6', { pipelineDir: p }).state, 'derived');
  const f7 = find('F7', { pipelineDir: p });
  assert.equal(f7.state, 'archived');
  assert.equal(f7.data.src, '2026-03');
  assert.equal(find('F6', { pipelineDir: p, from: 'pending' }), null);
});
