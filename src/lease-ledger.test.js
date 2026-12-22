'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const L = require('./lease-ledger.js');
const { detectTaskState } = require('./node-intake-server.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-ledger-'));
  return { dir, env: { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir } };
}

test('lend creates a lent lease that expires after the ttl and is written to leases.json in the nodes directory', () => {
  const { dir, env } = tmp();
  const lease = L.lendLease('t1', 'grimm', { ttlMs: 60000, now: T0, env });
  assert.deepEqual(lease, { taskId: 't1', nodeId: 'grimm', leasedAt: '2026-11-11T12:00:00.000Z', expiresAt: '2026-11-11T12:01:00.000Z', state: 'lent' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'leases.json'), 'utf8')), { t1: lease });
  assert.deepEqual(L.leaseFor('t1', env), lease);
  assert.equal(L.leaseFor('nope', env), null);
});

test('the default ttl is one hour and AGENT_MANAGER_LEASE_TTL_MS overrides it; junk falls back', () => {
  const { env } = tmp();
  assert.equal(L.defaultTtlMs(env), 3600 * 1000);
  assert.equal(L.lendLease('a', 'grimm', { now: T0, env }).expiresAt, '2026-11-11T13:00:00.000Z');
  assert.equal(L.defaultTtlMs({ ...env, AGENT_MANAGER_LEASE_TTL_MS: '1000' }), 1000);
  assert.equal(L.defaultTtlMs({ ...env, AGENT_MANAGER_LEASE_TTL_MS: 'soon' }), 3600 * 1000);
  assert.equal(L.defaultTtlMs({ ...env, AGENT_MANAGER_LEASE_TTL_MS: '-5' }), 3600 * 1000);
});

test('a ttl that is not a positive number falls back to the default instead of producing a broken expiry', () => {
  const { env } = tmp();
  for (const [i, bad] of [-5, 0, NaN, 'soon'].entries()) {
    assert.equal(L.lendLease('t' + i, 'grimm', { ttlMs: bad, now: T0, env }).expiresAt, '2026-11-11T13:00:00.000Z', String(bad));
  }
});

test('a second lend of a live lease is refused and leaves the first untouched', () => {
  const { env } = tmp();
  const first = L.lendLease('t1', 'grimm', { ttlMs: 60000, now: T0, env });
  assert.equal(L.lendLease('t1', 'other', { ttlMs: 60000, now: T0 + 1000, env }), null);
  assert.deepEqual(L.leaseFor('t1', env), first);
});

test('an expired or a returned lease can be lent again', () => {
  const { env } = tmp();
  L.lendLease('t1', 'grimm', { ttlMs: 1000, now: T0, env });
  assert.equal(L.lendLease('t1', 'b', { ttlMs: 1000, now: T0 + 1000, env }).nodeId, 'b', 'at expiresAt the lease no longer blocks');
  L.returnLease('t1', { now: T0 + 1500, env });
  assert.equal(L.lendLease('t1', 'c', { ttlMs: 1000, now: T0 + 2000, env }).nodeId, 'c');
});

test('return marks a lent lease returned once; unknown or already returned tasks give null', () => {
  const { env } = tmp();
  L.lendLease('t1', 'grimm', { now: T0, env });
  const r = L.returnLease('t1', { now: T0 + 5000, env });
  assert.equal(r.state, 'returned');
  assert.equal(r.returnedAt, '2026-11-11T12:00:05.000Z');
  assert.equal(L.returnLease('t1', { env }), null);
  assert.equal(L.returnLease('missing', { env }), null);
});

test('expireLeases expires exactly the lent leases whose time has come, returns them, and does not touch the others', () => {
  const { env } = tmp();
  L.lendLease('early', 'grimm', { ttlMs: 1000, now: T0, env });
  L.lendLease('late', 'grimm', { ttlMs: 9000, now: T0, env });
  L.lendLease('done', 'grimm', { ttlMs: 1000, now: T0, env });
  L.returnLease('done', { now: T0, env });
  assert.deepEqual(L.expireLeases({ now: T0 + 999, env }), [], 'nothing yet one millisecond before expiry');
  const expired = L.expireLeases({ now: T0 + 1000, env });
  assert.deepEqual(expired.map((l) => l.taskId), ['early']);
  assert.equal(L.leaseFor('early', env).state, 'expired');
  assert.equal(L.leaseFor('late', env).state, 'lent');
  assert.equal(L.leaseFor('done', env).state, 'returned');
  assert.deepEqual(L.expireLeases({ now: T0 + 1000, env }), [], 'a second sweep finds nothing new');
});

test('a damaged or non-object leases.json reads as empty and a new lend replaces it', () => {
  const { dir, env } = tmp();
  fs.writeFileSync(path.join(dir, 'leases.json'), '{oops');
  assert.deepEqual(L.listLeases(env), []);
  fs.writeFileSync(path.join(dir, 'leases.json'), '[1,2]');
  assert.deepEqual(L.listLeases(env), []);
  assert.ok(L.lendLease('t1', 'grimm', { now: T0, env }));
  assert.equal(L.listLeases(env).length, 1);
});

test('the nodes directory is created on demand', () => {
  const { dir } = tmp();
  const env = { HOME: '/x', AGENT_MANAGER_NODES_DIR: path.join(dir, 'deep', 'nodes') };
  assert.ok(L.lendLease('t1', 'grimm', { now: T0, env }));
  assert.ok(fs.existsSync(path.join(dir, 'deep', 'nodes', 'leases.json')));
});

test('main: list, lend, return and expire print JSON; a repeat lend and an unknown return exit 3; usage exits 2', () => {
  const { env } = tmp();
  const out = [];
  const run = (...argv) => L.main(argv, env, (s) => out.push(s));
  assert.equal(run('lend', 't1', 'grimm'), 0);
  assert.equal(JSON.parse(out.pop()).state, 'lent');
  assert.equal(run('lend', 't1', 'grimm'), 3);
  assert.match(out.pop(), /already has a live lease/);
  assert.equal(JSON.parse((run('list'), out.pop())).length, 1);
  assert.equal(run('return', 't1'), 0);
  assert.equal(JSON.parse(out.pop()).state, 'returned');
  assert.equal(run('return', 't1'), 3);
  assert.match(out.pop(), /no lent lease/);
  assert.equal(run('expire'), 0);
  assert.equal(out.pop(), '[]');
  assert.equal(run('lend', 'only-one-arg'), 2);
  assert.equal(run('bogus'), 2);
});

test('the CLI runs as a real process against a temp nodes directory', () => {
  const { dir, env } = tmp();
  const r = spawnSync(process.execPath, [path.join(__dirname, 'lease-ledger.js'), 'lend', 't9', 'grimm'], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'leases.json'), 'utf8')).t9.nodeId, 'grimm');
  assert.equal(spawnSync(process.execPath, [path.join(__dirname, 'lease-ledger.js')], { env: { ...process.env, ...env }, encoding: 'utf8' }).status, 2);
});

test('cancelLease deletes a lent lease and returns it; missing, returned and expired leases give null and nothing else changes', () => {
  const { env } = tmp();
  L.lendLease('a', 'grimm', { ttlMs: 1000, now: T0, env });
  L.lendLease('b', 'grimm', { ttlMs: 1000, now: T0, env });
  L.lendLease('c', 'grimm', { ttlMs: 1000, now: T0, env });
  L.lendLease('keep', 'grimm', { ttlMs: 9000, now: T0, env });
  L.returnLease('b', { now: T0, env });
  L.expireLeases({ now: T0 + 1000, env });
  const lent = L.leaseFor('keep', env);
  assert.deepEqual(L.cancelLease('keep', { env }), lent);
  assert.equal(L.leaseFor('keep', env), null, 'the lent lease is gone');
  L.lendLease('d', 'grimm', { ttlMs: 9000, now: T0, env });
  assert.equal(L.cancelLease('a', { env }), null, 'expired');
  assert.equal(L.cancelLease('b', { env }), null, 'returned');
  assert.equal(L.cancelLease('nope', { env }), null);
  assert.equal(L.leaseFor('a', env).state, 'expired');
  assert.equal(L.leaseFor('b', env).state, 'returned');
  assert.equal(L.leaseFor('d', env).state, 'lent', 'other leases are untouched');
  assert.ok(L.lendLease('keep', 'other', { now: T0, env }), 'a cancelled task can be lent again');
});

test('settleExpired: a blocked answer closes the lease as returned, keeps the reason, takes the record back in every dir and leaves a node-blocked trace', async () => {
  const { dir, env } = tmp();
  const dirs = ['a', 'b'].map((n) => { const d = path.join(dir, n); fs.mkdirSync(path.join(d, 'queue', 'pending'), { recursive: true }); return d; });
  const file = path.join(dirs[1], 'queue', 'pending', 't1.json');
  fs.writeFileSync(file, JSON.stringify({ id: 't1', leasedTo: 'grimm' }));
  L.lendLease('t1', 'grimm', { ttlMs: 1000, now: T0, env });
  const result = await L.settleExpired({ askNode: async () => ({ answer: 'blocked', reason: 'plan limit' }), pipelineDirs: dirs, now: T0 + 5000, env });
  assert.equal(result.blocked.length, 1);
  assert.deepEqual(result.released, []);
  const row = L.leaseFor('t1', env);
  assert.equal(row.state, 'returned');
  assert.equal(row.lastEvent, 'blocked');
  assert.equal(row.blockedReason, 'plan limit');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rec.leasedTo, undefined);
  assert.equal(rec.history[0].stage, 'node-blocked grimm');
  assert.match(rec.history[0].detail, /plan limit/);
});

test('settleExpired: an unknown answer clears leasedTo in EVERY pipeline dir, not only the first', async () => {
  const { dir, env } = tmp();
  const dirs = ['a', 'b'].map((n) => { const d = path.join(dir, n); fs.mkdirSync(path.join(d, 'queue', 'adhoc'), { recursive: true }); return d; });
  const file = path.join(dirs[1], 'queue', 'adhoc', 't2.json');
  fs.writeFileSync(file, JSON.stringify({ id: 't2', leasedTo: 'grimm' }));
  L.lendLease('t2', 'grimm', { ttlMs: 1000, now: T0, env });
  const result = await L.settleExpired({ askNode: async () => 'unknown', pipelineDirs: dirs, now: T0 + 5000, env });
  assert.equal(result.released.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).leasedTo, undefined);
});

test('detectTaskState: a copy only in queue/adhoc or queue/pending is unknown, not in-progress', () => {
  const { dir, env } = tmp();
  for (const state of ['adhoc', 'pending']) {
    fs.mkdirSync(path.join(dir, 'queue', state), { recursive: true });
    fs.writeFileSync(path.join(dir, 'queue', state, `only-${state}.json`), JSON.stringify({ id: `only-${state}` }));
    assert.equal(detectTaskState(`only-${state}`, dir, null, dir, { env }), 'unknown', `queue/${state} copy`);
  }
});

test('a genuinely in-progress lease renews at most RENEW_CAP times without a new event, then is reclaimed', async () => {
  const { dir, env } = tmp();
  const pipe = path.join(dir, 'pipe');
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'pending', 't3.json'), JSON.stringify({ id: 't3', leasedTo: 'grimm' }));
  const pipelineDirs = [pipe];
  L.lendLease('t3', 'grimm', { ttlMs: 1000, now: T0, env });
  const inProgress = async () => 'in-progress';
  let now = T0 + 1000;
  for (let i = 0; i < L.RENEW_CAP; i++) {
    const r = await L.settleExpired({ askNode: inProgress, pipelineDirs, now, env });
    assert.equal(r.renewed.length, 1, `renewal ${i + 1}`);
    now = Date.parse(L.leaseFor('t3', env).expiresAt);
  }
  assert.equal(L.leaseFor('t3', env).renewals, L.RENEW_CAP);
  const last = await L.settleExpired({ askNode: inProgress, pipelineDirs, now, env });
  assert.equal(last.renewed.length, 0, 'no renewal past the cap');
  assert.equal(last.released.length, 1, 'reclaimed once the cap is reached');
  assert.equal(L.leaseFor('t3', env).renewals, L.RENEW_CAP);
});

test('findOrphanedLeasedTo reports a leasedTo node that has no lent lease, and nothing once the lease is lent', () => {
  const tasks = [{ id: 't1', leasedTo: 'n1' }, { id: 't2', leasedTo: 'n2' }];
  const leases = [{ taskId: 't1', nodeId: 'n1', state: 'lent' }];
  assert.deepEqual(L.findOrphanedLeasedTo(tasks, leases), [{ taskId: 't2', node: 'n2' }]);
  assert.deepEqual(L.findOrphanedLeasedTo([{ id: 't1', leasedTo: 'n1' }], leases), []);
});
