'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cs = require('./critical-state.js');
const ledger = require('./critical-state-ledger.js');

const readLedger = (dir) => (fs.existsSync(path.join(dir, ledger.LEDGER_FILE)) ? fs.readFileSync(path.join(dir, ledger.LEDGER_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

// Every test gets its own instances dir, so the real critical-state.json is never read or written.
function withInstances(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-state-'));
  const prev = process.env.AGENT_MANAGER_INSTANCES_DIR;
  process.env.AGENT_MANAGER_INSTANCES_DIR = dir;
  try { return fn(dir); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = prev; }
}
const NOW = new Date('2026-12-01T08:00:00.000Z');

test('the slot: empty at first, set, read back, cleared', () => withInstances((dir) => {
  assert.equal(cs.readCritical(dir), null);
  const r = cs.setCritical({ type: 'task', id: 'adhoc-one-1796000000001', setBy: 'owner' }, dir, NOW);
  assert.deepEqual(r, { ok: true, state: { type: 'task', id: 'adhoc-one-1796000000001', setAt: '2026-12-01T08:00:00.000Z', setBy: 'owner' } });
  assert.deepEqual(cs.readCritical(dir), r.state);
  assert.equal(fs.existsSync(path.join(dir, cs.FILE_NAME)), true, 'one file in the shared instances dir');
  assert.deepEqual(cs.clearCritical(dir), { ok: true, cleared: r.state });
  assert.equal(cs.readCritical(dir), null);
  assert.deepEqual(cs.clearCritical(dir), { ok: true, cleared: null });
}));

test('a second critical is REFUSED and names the current one; the same one again is fine; there is no waiting list', () => withInstances((dir) => {
  cs.setCritical({ type: 'feature', id: 'feature-a', setBy: 'owner' }, dir, NOW);
  const refused = cs.setCritical({ type: 'task', id: 'adhoc-two-1796000000002' }, dir, NOW);
  assert.equal(refused.ok, false);
  assert.equal(refused.refused, true);
  assert.match(refused.error, /refused: feature feature-a \(set 2026-12-01T08:00:00.000Z by owner\) is critical/);
  assert.match(refused.error, /Only one task or feature can be critical at a time; clear it first/);
  assert.equal(cs.setCritical({ type: 'feature', id: 'feature-b' }, dir, NOW).refused, true, 'another feature is refused too');
  assert.deepEqual(cs.readCritical(dir).id, 'feature-a', 'the slot is unchanged');
  assert.equal(cs.setCritical({ type: 'feature', id: 'feature-a' }, dir, NOW).unchanged, true);
  cs.clearCritical(dir);
  assert.equal(cs.setCritical({ type: 'task', id: 'adhoc-two-1796000000002' }, dir, NOW).ok, true, 'after a clear the next one is accepted');
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('critical')).length, 1, 'nothing is queued anywhere');
}));

test('bad input is an error, not a refusal, and writes nothing; a damaged file reads as nothing critical', () => withInstances((dir) => {
  for (const bad of [{ type: 'hub', id: 'x1' }, { type: 'task', id: '' }, { type: 'task', id: '../etc' }, { type: 'feature', id: 'has space' }, { type: 'task' }]) {
    const r = cs.setCritical(bad, dir, NOW);
    assert.deepEqual([r.ok, r.refused], [false, false], JSON.stringify(bad));
  }
  assert.equal(fs.existsSync(path.join(dir, cs.FILE_NAME)), false);
  fs.writeFileSync(path.join(dir, cs.FILE_NAME), '{broken');
  assert.equal(cs.readCritical(dir), null);
  fs.writeFileSync(path.join(dir, cs.FILE_NAME), JSON.stringify({ type: 'planet', id: 'x1' }));
  assert.equal(cs.readCritical(dir), null);
}));

test('isCritical: a critical task covers itself and the pieces of its hub; a critical feature covers every task with that slug, hub pieces through their hub', () => {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-pipe-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'coordinating'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'coordinating', 'adhoc-hub-1796000000009.json'), JSON.stringify({ id: 'adhoc-hub-1796000000009', featureSlug: 'feature-a' }));
  const task = { type: 'task', id: 'adhoc-hub-1796000000009' };
  assert.equal(cs.isCritical({ id: 'adhoc-hub-1796000000009' }, task), true);
  assert.equal(cs.isCritical({ id: 'HUB0001-01-piece', parentHub: 'adhoc-hub-1796000000009' }, task), true);
  assert.equal(cs.isCritical({ id: 'adhoc-other-1796000000010' }, task), false);
  const feature = { type: 'feature', id: 'feature-a' };
  assert.equal(cs.isCritical({ id: 'a', featureSlug: 'feature-a' }, feature), true);
  assert.equal(cs.isCritical({ id: 'b', featureSlug: 'feature-b' }, feature), false);
  assert.equal(cs.isCritical({ id: 'c' }, feature), false);
  assert.equal(cs.isCritical({ id: 'HUB0001-02-piece', parentHub: 'adhoc-hub-1796000000009' }, feature, { pipelineDir: pipe, cache: new Map() }), true, 'a hub piece takes its hub\'s feature');
  assert.equal(cs.isCritical({ id: 'a', featureSlug: 'feature-a' }, null), false);
  assert.equal(cs.isCritical(null, feature), false);
});

test('compareCritical: critical first, no difference otherwise', () => {
  assert.deepEqual([cs.compareCritical(true, false), cs.compareCritical(false, true), cs.compareCritical(true, true), cs.compareCritical(false, false)], [-1, 1, 0, 0]);
});

test('a critical task that is finished frees the slot: merged in queue/done or archived under it; an open one and a critical feature stay', () => withInstances((dir) => {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-pipe-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'done', '_archived_no_action'), { recursive: true });
  fs.mkdirSync(path.join(pipe, 'queue', 'pending'), { recursive: true });
  const id = 'adhoc-three-1796000000003';
  cs.setCritical({ type: 'task', id }, dir, NOW);
  fs.writeFileSync(path.join(pipe, 'queue', 'pending', `${id}.json`), '{}');
  assert.equal(cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir), false);
  assert.ok(cs.readCritical(dir));
  fs.writeFileSync(path.join(pipe, 'queue', 'done', `${id}.json`), '{}');
  assert.equal(cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir), true);
  assert.equal(cs.readCritical(dir), null);
  cs.setCritical({ type: 'task', id: 'adhoc-four-1796000000004' }, dir, NOW);
  fs.writeFileSync(path.join(pipe, 'queue', 'done', '_archived_no_action', 'adhoc-four-1796000000004.json'), '{}');
  assert.equal(cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir), true);
  cs.setCritical({ type: 'feature', id: 'feature-a' }, dir, NOW);
  fs.writeFileSync(path.join(pipe, 'queue', 'done', 'feature-a.json'), '{}');           // a done record that happens to carry the slug as its name
  assert.equal(cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir), false, 'a feature is cleared by hand or by Feature Forge');
  assert.equal(cs.readCritical(dir).id, 'feature-a');
  assert.equal(cs.clearIfTaskFinished(null, pipe, dir), false);
}));

test('the audit line is written once per task and lane, not once per tick', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-audit-'));
  const entry = { taskId: 't1', lane: 'worker-3090', critical: 'task t1', ahead: 2 };
  cs.recordCriticalAudit(dir, entry); cs.recordCriticalAudit(dir, entry); cs.recordCriticalAudit(dir, { ...entry, lane: 'worker-cloud2' });
  const lines = fs.readFileSync(path.join(dir, cs.AUDIT_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.lane), ['worker-3090', 'worker-cloud2']);
  assert.ok(lines[0].ts);
});

test('CLI clear with --by writes one clear line with that by', () => withInstances((dir) => {
  const cli = path.join(__dirname, 'critical-state.js');
  cs.setCritical({ type: 'task', id: 'adhoc-six-1796000000006', setBy: 'owner' }, dir, NOW);
  const r = spawnSync(process.execPath, [cli, 'clear', '--by', 'owner'], { env: { ...process.env, AGENT_MANAGER_INSTANCES_DIR: dir, AGENT_MANAGER_PIPELINE_DIR: dir }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  const clears = readLedger(dir).filter((l) => l.outcome === 'clear');
  assert.equal(clears.length, 1);
  assert.deepEqual([clears[0].by, clears[0].id], ['owner', 'adhoc-six-1796000000006']);
}));

test('clearIfTaskFinished on a queue/done task writes one self-clear line', () => withInstances((dir) => {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-pipe-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'done'), { recursive: true });
  const id = 'adhoc-seven-1796000000007';
  cs.setCritical({ type: 'task', id }, dir, NOW);
  fs.writeFileSync(path.join(pipe, 'queue', 'done', `${id}.json`), '{}');
  assert.equal(cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir), true);
  const selfClears = readLedger(dir).filter((l) => l.outcome === 'clear' && l.by === 'self-clear');
  assert.equal(selfClears.length, 1);
  assert.equal(selfClears[0].reason, 'task in queue/done');
}));

test('Case A: a task in queue/coordinating keeps the slot, returns false, and writes no self-clear line', () => withInstances((dir) => {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-pipe-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'coordinating'), { recursive: true });
  const id = 'adhoc-eight-1796000000008';
  cs.setCritical({ type: 'task', id }, dir, NOW);
  fs.writeFileSync(path.join(pipe, 'queue', 'coordinating', `${id}.json`), '{}');
  assert.equal(cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir), false);
  assert.equal(cs.readCritical(dir).id, id);
  assert.equal(readLedger(dir).filter((l) => l.by === 'self-clear').length, 0);
}));

test('Case B: a queue/done task still clears when the ledger append throws; the error counter is 1', () => withInstances((dir) => {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-pipe-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'done'), { recursive: true });
  const id = 'adhoc-nine-1796000000010';
  cs.setCritical({ type: 'task', id }, dir, NOW);
  fs.writeFileSync(path.join(pipe, 'queue', 'done', `${id}.json`), '{}');
  cs._resetLedgerErrorCount();
  const real = ledger.appendLedger;
  ledger.appendLedger = () => { throw new Error('forced append failure'); };
  try { assert.equal(cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir), true); } finally { ledger.appendLedger = real; }
  assert.equal(cs.readCritical(dir), null);
  assert.equal(cs.ledgerErrorCount(), 1);
}));

test('status with an empty slot names the last logged clear', () => withInstances((dir) => {
  const cli = path.join(__dirname, 'critical-state.js');
  cs.setCritical({ type: 'task', id: 'adhoc-ten-1796000000011', setBy: 'owner' }, dir, NOW);
  cs.clearCritical(dir, { by: 'owner', reason: 'manual' });
  const r = spawnSync(process.execPath, [cli, 'status'], { env: { ...process.env, AGENT_MANAGER_INSTANCES_DIR: dir, AGENT_MANAGER_PIPELINE_DIR: dir }, encoding: 'utf8' });
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.critical, null);
  assert.deepEqual([out.lastClear.by, out.lastClear.id], ['owner', 'adhoc-ten-1796000000011']);
}));

test('command line: status, set-task, a refused set exits 3, clear', () => withInstances((dir) => {
  const cli = path.join(__dirname, 'critical-state.js');
  const run = (...args) => { const r = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, AGENT_MANAGER_INSTANCES_DIR: dir, AGENT_MANAGER_PIPELINE_DIR: dir }, encoding: 'utf8' }); return { code: r.status, out: JSON.parse(r.stdout.trim().split('\n').pop()) }; };
  assert.deepEqual(run('status'), { code: 0, out: { ok: true, critical: null, lastClear: 'cleared outside the app (no ledger entry)' } });
  const set = run('set-task', 'adhoc-five-1796000000005', '--by', 'owner');
  assert.deepEqual([set.code, set.out.ok, set.out.state.setBy], [0, true, 'owner']);
  const second = run('set-feature', 'feature-a');
  assert.deepEqual([second.code, second.out.refused], [3, true]);
  assert.equal(run('status').out.critical.id, 'adhoc-five-1796000000005');
  assert.equal(run('clear').out.cleared.id, 'adhoc-five-1796000000005');
  assert.equal(run('bogus').code, 2);
}));
