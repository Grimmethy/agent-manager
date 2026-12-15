'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cs = require('./critical-state.js');
// The real machine-wide slot (AGENT_MANAGER_CRITICAL_STATE_DIR, set in agent-manager.env) must never be read or written by a test run.
delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;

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

test('command line: status, set-task, a refused set exits 3, clear', () => withInstances((dir) => {
  const cli = path.join(__dirname, 'critical-state.js');
  const run = (...args) => { const r = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, AGENT_MANAGER_INSTANCES_DIR: dir, AGENT_MANAGER_PIPELINE_DIR: dir }, encoding: 'utf8' }); return { code: r.status, out: JSON.parse(r.stdout.trim().split('\n').pop()) }; };
  assert.deepEqual(run('status'), { code: 0, out: { ok: true, critical: null } });
  const set = run('set-task', 'adhoc-five-1796000000005', '--by', 'owner');
  assert.deepEqual([set.code, set.out.ok, set.out.state.setBy], [0, true, 'owner']);
  const second = run('set-feature', 'feature-a');
  assert.deepEqual([second.code, second.out.refused], [3, true]);
  assert.equal(run('status').out.critical.id, 'adhoc-five-1796000000005');
  assert.equal(run('clear').out.cleared.id, 'adhoc-five-1796000000005');
  assert.equal(run('bogus').code, 2);
}));

// ---- one slot for the whole machine: AGENT_MANAGER_CRITICAL_STATE_DIR (2026-12-02, FF-8) ----
function withSharedDir(fn) {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-shared-'));
  const prev = process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;
  process.env.AGENT_MANAGER_CRITICAL_STATE_DIR = shared;
  try { return fn(shared); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR; else process.env.AGENT_MANAGER_CRITICAL_STATE_DIR = prev; }
}

test('shared dir: a slot set from one project is the slot every other project reads and clears; no per-project file is written', () => withSharedDir((shared) => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-proj-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-proj-b-'));
  const prev = process.env.AGENT_MANAGER_INSTANCES_DIR;
  try {
    process.env.AGENT_MANAGER_INSTANCES_DIR = path.join(a, 'instances');   // a lane whose home is project A
    const r = cs.setCritical({ type: 'task', id: 'adhoc-shared-1796000000009', setBy: 'owner' }, a, NOW);
    assert.equal(r.ok, true);
    process.env.AGENT_MANAGER_INSTANCES_DIR = path.join(b, 'instances');   // a lane whose home is project B
    assert.deepEqual(cs.readCritical(b), r.state, 'project B sees the slot set from A');
    assert.equal(fs.existsSync(path.join(shared, cs.FILE_NAME)), true, 'the one file is in the shared dir');
    assert.equal(fs.existsSync(path.join(a, 'instances', cs.FILE_NAME)), false, 'nothing per project');
    assert.equal(cs.setCritical({ type: 'task', id: 'adhoc-other-1796000000010' }, b, NOW).refused, true, 'B is refused: the one slot is taken');
    assert.deepEqual(cs.clearCritical(b), { ok: true, cleared: r.state });
    process.env.AGENT_MANAGER_INSTANCES_DIR = path.join(a, 'instances');
    assert.equal(cs.readCritical(a), null, 'cleared for A too');
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCES_DIR; else process.env.AGENT_MANAGER_INSTANCES_DIR = prev;
  }
}));

test('shared dir: the CLI run under two different pipeline dirs reads and writes the same slot; unset, each project has its own as before', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-cli-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-cli-b-'));
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-cli-shared-'));
  const base = { ...process.env };
  delete base.AGENT_MANAGER_INSTANCES_DIR;
  const run = (dir, extra, ...args) => JSON.parse(spawnSync(process.execPath, [path.join(__dirname, 'critical-state.js'), ...args], { env: { ...base, AGENT_MANAGER_PIPELINE_DIR: dir, ...extra }, encoding: 'utf8' }).stdout);
  const on = { AGENT_MANAGER_CRITICAL_STATE_DIR: shared };
  assert.equal(run(a, on, 'set-task', 'adhoc-cli-shared-1796000000011').ok, true);
  assert.equal(run(b, on, 'status').critical.id, 'adhoc-cli-shared-1796000000011');
  assert.equal(run(b, on, 'clear').cleared.id, 'adhoc-cli-shared-1796000000011');
  assert.equal(run(a, on, 'status').critical, null);
  const off = { AGENT_MANAGER_CRITICAL_STATE_DIR: '' };
  assert.equal(run(a, off, 'set-task', 'adhoc-cli-a-only-1796000000012').ok, true);
  assert.equal(run(b, off, 'status').critical, null, 'unset: project B does not see project A slot');
  assert.equal(run(a, off, 'status').critical.id, 'adhoc-cli-a-only-1796000000012');
  assert.equal(fs.existsSync(path.join(a, 'instances', cs.FILE_NAME)), true, 'unset: the old per-project file');
});
