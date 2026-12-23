'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { claimRecord, releaseRecord, parseOwner, claimDirFor } = require('../src/record-claim.js');

const MODULE = path.join(__dirname, '..', 'src', 'record-claim.js');
const alive = () => true;
const dead = () => false;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'record-claim-'));
}

// A real fs with some calls overridden. calls.rename records every renameSync as [from, to].
function spyFs(overrides = {}) {
  const calls = { rename: [], mkdir: [], read: [] };
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    calls.rename.push([from, to]);
    if (overrides.renameSync) return overrides.renameSync(from, to, () => fs.renameSync(from, to));
    return fs.renameSync(from, to);
  };
  wrapped.mkdirSync = (p, o) => {
    calls.mkdir.push(p);
    if (overrides.mkdirSync) return overrides.mkdirSync(p, o, () => fs.mkdirSync(p, o));
    return fs.mkdirSync(p, o);
  };
  wrapped.readFileSync = (p, o) => {
    calls.read.push(p);
    if (overrides.readFileSync) return overrides.readFileSync(p, o, () => fs.readFileSync(p, o));
    return fs.readFileSync(p, o);
  };
  wrapped.writeFileSync = (...a) => fs.writeFileSync(...a);
  wrapped.rmSync = (...a) => fs.rmSync(...a);
  return { fs: wrapped, calls };
}

function err(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}

// Install a claim owned by someone else directly on disk.
function plant(dir, name, ownerText) {
  const d = path.join(dir, `${name}.d`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'owner'), ownerText);
  return d;
}

function scratchLeft(dir) {
  return fs.readdirSync(dir).filter((n) => n.startsWith('.'));
}

test('parseOwner', () => {
  assert.deepEqual(parseOwner('123 lane-a\n'), { pid: 123, instanceId: 'lane-a' });
  assert.deepEqual(parseOwner('7'), { pid: 7, instanceId: '' });
  assert.equal(parseOwner(''), null);
  assert.equal(parseOwner('abc x'), null);
  assert.equal(parseOwner('0 x'), null);
  assert.equal(parseOwner('-3 x'), null);
  assert.equal(parseOwner(null), null);
});

test('default claims dir is review-claims under sharedInstancesDir()', () => {
  const saved = process.env.AGENT_MANAGER_INSTANCES_DIR;
  try {
    delete process.env.AGENT_MANAGER_INSTANCES_DIR;
    assert.equal(claimDirFor('r.json', { pipelineDir: '/p' }), path.join('/p', 'instances', 'review-claims', 'r.json.d'));
    process.env.AGENT_MANAGER_INSTANCES_DIR = '/shared/inst';
    assert.equal(claimDirFor('r.json', { pipelineDir: '/p' }), path.join('/shared/inst', 'review-claims', 'r.json.d'));
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = saved;
  }
});

test('(1) fresh claim writes owner and started, nothing outside claimsDir', () => {
  const parent = tmpDir();
  const dir = path.join(parent, 'claims');
  fs.mkdirSync(dir);
  const r = claimRecord('a.json', { claimsDir: dir, pid: 4242, instanceId: 'lane-x', now: () => new Date('2026-01-02T03:04:05Z') });
  assert.equal(r.status, 'claimed');
  assert.equal(r.dir, path.join(dir, 'a.json.d'));
  assert.equal(fs.readFileSync(path.join(dir, 'a.json.d', 'owner'), 'utf8'), '4242 lane-x\n');
  const started = fs.readFileSync(path.join(dir, 'a.json.d', 'started'), 'utf8').trim();
  assert.equal(new Date(started).toISOString(), '2026-01-02T03:04:05.000Z');
  assert.deepEqual(fs.readdirSync(dir), ['a.json.d']);
  assert.deepEqual(fs.readdirSync(parent), ['claims']);
});

test('(1b) creates a missing claimsDir once', () => {
  const dir = path.join(tmpDir(), 'not', 'yet');
  const r = claimRecord('a', { claimsDir: dir, pid: 1, instanceId: 'i' });
  assert.equal(r.status, 'claimed');
  assert.ok(fs.existsSync(path.join(dir, 'a.d', 'owner')));
});

test('(2) live owner: already-claimed, owner unchanged, no scratch left', () => {
  const dir = tmpDir();
  assert.equal(claimRecord('a', { claimsDir: dir, pid: 100, instanceId: 'one' }).status, 'claimed');
  const r = claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: alive });
  assert.equal(r.status, 'already-claimed');
  assert.deepEqual(r.owner, { pid: 100, instanceId: 'one' });
  assert.equal(fs.readFileSync(path.join(dir, 'a.d', 'owner'), 'utf8'), '100 one\n');
  assert.deepEqual(scratchLeft(dir), []);
});

test('(3) dead owner is taken over, no tombstone left', () => {
  const dir = tmpDir();
  plant(dir, 'a', '100 one\n');
  const r = claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: dead });
  assert.equal(r.status, 'claimed');
  assert.equal(fs.readFileSync(path.join(dir, 'a.d', 'owner'), 'utf8'), '200 two\n');
  assert.ok(!fs.existsSync(path.join(dir, 'a.d', '.takeover')));
  assert.deepEqual(scratchLeft(dir), []);
});

test('(4) takeover rename ENOENT -> already-claimed, and no claim rename follows', () => {
  const dir = tmpDir();
  const final = plant(dir, 'a', '100 one\n');
  const { fs: fake, calls } = spyFs({
    renameSync: (from, to, real) => {
      if (path.basename(to).includes('.tomb-')) throw err('ENOENT');
      return real();
    },
  });
  const r = claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: dead, fs: fake });
  assert.equal(r.status, 'already-claimed');
  // Renames: 1) the first staging rename (fails ENOTEMPTY), 2) the takeover rename (injected ENOENT). Nothing after.
  assert.equal(calls.rename.length, 2);
  assert.equal(calls.rename[0][1], final);
  assert.ok(path.basename(calls.rename[1][1]).includes('.tomb-'));
  const tombIdx = calls.rename.findIndex(([, to]) => path.basename(to).includes('.tomb-'));
  assert.ok(!calls.rename.slice(tombIdx + 1).some(([, to]) => to === final), 'no claim rename into <name>.d after the failed takeover');
  assert.ok(!fs.existsSync(path.join(final, '.takeover')), 'takeover marker removed');
  assert.equal(fs.readFileSync(path.join(final, 'owner'), 'utf8'), '100 one\n');
  assert.deepEqual(scratchLeft(dir), []);
});

test('(5) .takeover already held -> already-claimed, dead claim intact', () => {
  const dir = tmpDir();
  const final = plant(dir, 'a', '100 one\n');
  fs.mkdirSync(path.join(final, '.takeover'));
  const { fs: fake, calls } = spyFs();
  const r = claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: dead, fs: fake });
  assert.equal(r.status, 'already-claimed');
  assert.ok(fs.existsSync(path.join(final, '.takeover')));
  assert.equal(fs.readFileSync(path.join(final, 'owner'), 'utf8'), '100 one\n');
  assert.ok(!calls.rename.some(([, to]) => path.basename(to).includes('.tomb-')));
  assert.deepEqual(scratchLeft(dir), []);
});

test('(6) owner changed after taking the marker -> already-claimed, marker removed, no rename', () => {
  const dir = tmpDir();
  const final = plant(dir, 'a', '100 one\n');
  let ownerReads = 0;
  const { fs: fake, calls } = spyFs({
    readFileSync: (p, o, real) => {
      if (p === path.join(final, 'owner')) {
        ownerReads += 1;
        if (ownerReads >= 2) return '300 three\n';
      }
      return real();
    },
  });
  const r = claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: (pid) => pid === 300, fs: fake });
  assert.equal(r.status, 'already-claimed');
  assert.deepEqual(r.owner, { pid: 300, instanceId: 'three' });
  assert.ok(!fs.existsSync(path.join(final, '.takeover')));
  assert.ok(!calls.rename.some(([, to]) => path.basename(to).includes('.tomb-')));
  assert.ok(fs.existsSync(path.join(final, 'owner')));
});

test('(6b) owner pid alive on re-check -> already-claimed, marker removed', () => {
  const dir = tmpDir();
  const final = plant(dir, 'a', '100 one\n');
  let checks = 0;
  const { fs: fake, calls } = spyFs();
  const r = claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: () => (checks++ > 0), fs: fake });
  assert.equal(r.status, 'already-claimed');
  assert.ok(!fs.existsSync(path.join(final, '.takeover')));
  assert.ok(!calls.rename.some(([, to]) => path.basename(to).includes('.tomb-')));
});

for (const code of ['ENOTEMPTY', 'EEXIST']) {
  test(`(7) staging rename ${code} with live owner -> already-claimed, staging removed`, () => {
    const dir = tmpDir();
    plant(dir, 'a', '100 one\n');
    const { fs: fake } = spyFs({ renameSync: () => { throw err(code); } });
    const r = claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: alive, fs: fake });
    assert.equal(r.status, 'already-claimed');
    assert.deepEqual(scratchLeft(dir), []);
  });
}

test('(8) claim dir without an owner file -> already-claimed, owner null', () => {
  const dir = tmpDir();
  const final = path.join(dir, 'a.d');
  fs.mkdirSync(final);
  fs.writeFileSync(path.join(final, 'started'), 'x\n'); // non-empty, but no owner
  const r = claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: dead });
  assert.equal(r.status, 'already-claimed');
  assert.equal(r.owner, null);
  assert.ok(fs.existsSync(path.join(final, 'started')));
  assert.deepEqual(scratchLeft(dir), []);
});

test('(9) release', () => {
  const dir = tmpDir();
  const me = { claimsDir: dir, pid: 100, instanceId: 'one' };
  assert.equal(claimRecord('a', me).status, 'claimed');
  assert.equal(releaseRecord('a', { claimsDir: dir, pid: 999, instanceId: 'one' }), 'not-owner');
  assert.equal(releaseRecord('a', { claimsDir: dir, pid: 100, instanceId: 'other' }), 'not-owner');
  assert.ok(fs.existsSync(path.join(dir, 'a.d', 'owner')));
  assert.equal(releaseRecord('a', me), 'released');
  assert.ok(!fs.existsSync(path.join(dir, 'a.d')));
  assert.deepEqual(scratchLeft(dir), []);
  assert.equal(releaseRecord('a', me), 'not-claimed');
});

test('(10) unexpected EACCES on staging mkdir throws', () => {
  const dir = tmpDir();
  const { fs: fake } = spyFs({ mkdirSync: () => { throw err('EACCES'); } });
  assert.throws(() => claimRecord('a', { claimsDir: dir, pid: 1, instanceId: 'i', fs: fake }), /EACCES/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('(10b) unexpected error on the takeover rename throws and removes the marker', () => {
  const dir = tmpDir();
  const final = plant(dir, 'a', '100 one\n');
  const { fs: fake } = spyFs({
    renameSync: (from, to, real) => {
      if (path.basename(to).includes('.tomb-')) throw err('EIO');
      return real();
    },
  });
  assert.throws(() => claimRecord('a', { claimsDir: dir, pid: 200, instanceId: 'two', pidAlive: dead, fs: fake }), /EIO/);
  assert.ok(!fs.existsSync(path.join(final, '.takeover')));
});

test('(11) invalid names throw TypeError', () => {
  const dir = tmpDir();
  for (const n of ['', 'a/b', '..', '.', '.x', 'a\0b', undefined, 5]) {
    assert.throws(() => claimRecord(n, { claimsDir: dir }), TypeError, String(n));
    assert.throws(() => releaseRecord(n, { claimsDir: dir }), TypeError, String(n));
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('(12a) sequential callers: exactly one claims', () => {
  const dir = tmpDir();
  const results = [];
  for (let i = 0; i < 10; i++) results.push(claimRecord('a', { claimsDir: dir, pid: 1000 + i, instanceId: `w${i}`, pidAlive: alive }).status);
  assert.equal(results.filter((s) => s === 'claimed').length, 1);
  assert.deepEqual(scratchLeft(dir), []);
});

test('(12b) 10 concurrent processes: exactly one claims', async () => {
  const dir = tmpDir();
  // Every child claims as the (alive) test process pid with its own instance id, so no takeover can happen.
  const script = `const {claimRecord}=require(${JSON.stringify(MODULE)});` +
    `process.stdout.write(claimRecord('a',{claimsDir:process.argv[1],pid:Number(process.argv[2]),instanceId:process.argv[3]}).status);`;
  const run = (i) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', script, dir, String(process.pid), `w${i}`]);
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('error', reject);
    c.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`child exit ${code}`))));
  });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => run(i)));
  assert.equal(results.filter((s) => s === 'claimed').length, 1, results.join(','));
  assert.equal(results.filter((s) => s === 'already-claimed').length, 9);
  assert.deepEqual(scratchLeft(dir), []);
});
