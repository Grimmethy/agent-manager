'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
// No registered project: a test run never looks into the real queues. Set before pool-projects.js is loaded.
process.env.AGENT_MANAGER_PROJECTS_PATH = path.join(os.tmpdir(), 'critical-state-no-projects.json');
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
  const r = cs.setCritical({ type: 'task', id: 'adhoc-one-1796000000001', setBy: 'operator-ui' }, dir, NOW);
  assert.deepEqual(r, { ok: true, state: { type: 'task', id: 'adhoc-one-1796000000001', setAt: '2026-12-01T08:00:00.000Z', setBy: 'operator-ui' } });
  assert.deepEqual(cs.readCritical(dir), r.state);
  assert.equal(fs.existsSync(path.join(dir, cs.FILE_NAME)), true, 'one file in the shared instances dir');
  assert.deepEqual(cs.clearCritical(dir, r.state.id), { ok: true, cleared: r.state });
  assert.equal(cs.readCritical(dir), null);
  assert.deepEqual(cs.clearCritical(dir, r.state.id), { ok: true, cleared: null });
}));

const owner = (type, id) => ({ type, id, setBy: 'operator-ui' });
const ids = (list) => list.map((i) => i.id);

// The list lock and the read-again rule: a write that changes the list applies its own change to the list as it is under the lock.
test('an add made while a project fill-in is between its scan and its write is kept', () => withInstances((dir) => {
  cs.setCritical(owner('task', 'adhoc-fill-1'), dir, NOW);
  cs.readCriticalState(dir, {
    lookup: () => '/fake/repo',
    afterScan: () => { assert.equal(cs.setCritical(owner('task', 'adhoc-fill-2'), dir, NOW).ok, true); },
  });
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-fill-1', 'adhoc-fill-2']);
  assert.equal(cs.readCriticalList(dir)[0].project, '/fake/repo', 'the fill-in still lands on the first item');
}));

test('a finished item leaves while the list it is removed from holds an item added after it was read', () => withInstances((dir) => {
  cs.setCritical(owner('task', 'adhoc-fin-1'), dir, NOW);
  const pipe = taskFixture([['done', 'adhoc-fin-1', { id: 'adhoc-fin-1', mergedAt: '2026-12-19T00:00:00Z' }]]);
  const first = cs.readCritical(dir);
  assert.equal(cs.setCritical(owner('task', 'adhoc-fin-2'), dir, NOW).ok, true);
  assert.equal(cs.clearIfTaskFinished(first, pipe, dir), true);
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-fin-2']);
}));

test('a held list lock: an add and a clear answer ok:false with a reason; the list file is unchanged; the fill-in is skipped', () => withInstances((dir) => {
  cs.setCritical(owner('task', 'adhoc-lk-1'), dir, NOW);
  const file = path.join(dir, cs.FILE_NAME);
  const lock = `${file}.lock`;
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(lock, `999 ${Date.now()}\n`);
  try {
    const add = cs.setCritical(owner('task', 'adhoc-lk-2'), dir, NOW);
    assert.deepEqual([add.ok, add.refused], [false, false]);
    assert.match(add.error, /busy/);
    const clr = cs.clearCritical(dir, 'adhoc-lk-1');
    assert.equal(clr.ok, false);
    assert.match(clr.error, /busy/);
    const r = cs.readCriticalState(dir, { lookup: () => '/fake/repo' });
    assert.deepEqual(ids(r.items), ['adhoc-lk-1']);
    assert.equal(r.items[0].project, '/fake/repo', 'the reader keeps its answer');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'the list file is unchanged');
  } finally { fs.unlinkSync(lock); }
}));

test('a stale list lock (older than 5 s) is taken over and the add succeeds', () => withInstances((dir) => {
  const lock = path.join(dir, `${cs.FILE_NAME}.lock`);
  fs.writeFileSync(lock, '999 0\n');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  assert.equal(cs.setCritical(owner('task', 'adhoc-st-1'), dir, NOW).ok, true);
  assert.equal(fs.existsSync(lock), false, 'the lock is released');
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-st-1']);
}));

test('five items are accepted in order; a sixth is refused and the refusal names the five; a listed one again changes nothing', () => withInstances((dir) => {
  const five = ['adhoc-a-1', 'adhoc-b-2', 'adhoc-c-3', 'adhoc-d-4'];
  for (const id of five) assert.equal(cs.setCritical(owner('task', id), dir, NOW).ok, true, id);
  assert.equal(cs.setCritical(owner('feature', 'feature-e'), dir, NOW).ok, true);
  assert.deepEqual(ids(cs.readCriticalList(dir)), [...five, 'feature-e']);
  assert.equal(cs.readCritical(dir).id, 'adhoc-a-1', 'one-item callers get the first');
  const refused = cs.setCritical(owner('task', 'adhoc-f-6'), dir, NOW);
  assert.deepEqual([refused.ok, refused.refused], [false, true]);
  assert.match(refused.error, /full \(5 of 5\)/);
  for (const id of [...five, 'feature-e']) assert.match(refused.error, new RegExp(id));
  assert.equal(cs.readCriticalList(dir).length, 5);
  assert.deepEqual(cs.readSuggestions(dir), [], 'a refusal of the owner is not a suggestion');
  assert.equal(cs.setCritical(owner('feature', 'feature-e'), dir, NOW).unchanged, true);
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('critical')).length, 1, 'nothing is queued anywhere');
  assert.equal(cs.clearCritical(dir, 'adhoc-b-2').cleared.id, 'adhoc-b-2');
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-a-1', 'adhoc-c-3', 'adhoc-d-4', 'feature-e']);
  assert.equal(cs.clearCritical(dir, 'not-listed').cleared, null);
  assert.equal(cs.readCriticalList(dir).length, 4);
  assert.equal(cs.setCritical(owner('task', 'adhoc-f-6'), dir, NOW).ok, true, 'after a clear the next one is accepted');
  const beforeNoId = cs.readCriticalList(dir);
  const noId = cs.clearCritical(dir);
  assert.deepEqual([noId.ok, noId.refused, noId.cleared], [false, true, null], 'a clear with no id is refused');
  assert.deepEqual(cs.readCriticalList(dir), beforeNoId, 'a refused clear with no id leaves the list unchanged');
  assert.equal(cs.clearCritical(dir, 'adhoc-a-1').cleared.id, 'adhoc-a-1');
}));

test('a clear with no id is refused: the list file is byte-identical and no slot-change line is logged; an id clear removes only that item', () => withInstances((dir) => {
  cs.setCritical(owner('task', 'adhoc-a-1'), dir, NOW);
  cs.setCritical(owner('task', 'adhoc-b-2'), dir, NOW);
  const file = path.join(dir, cs.FILE_NAME);
  const before = fs.readFileSync(file, 'utf8');
  const logFile = path.join(path.dirname(cs._statePath(dir)), cs.AUDIT_FILE);
  const logBefore = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  const r = cs.clearCritical(dir);
  assert.deepEqual([r.ok, r.refused, r.cleared], [false, true, null]);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the list file is unchanged');
  const logAfter = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  assert.equal(logAfter, logBefore, 'a refused clear writes no log line');
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-a-1', 'adhoc-b-2']);
  assert.equal(cs.clearCritical(dir, 'adhoc-b-2').cleared.id, 'adhoc-b-2');
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-a-1']);
}));

test('AGENT_MANAGER_CRITICAL_MAX sets the size; an unusable value keeps five', () => withInstances((dir) => {
  const prev = process.env.AGENT_MANAGER_CRITICAL_MAX;
  try {
    process.env.AGENT_MANAGER_CRITICAL_MAX = '2';
    assert.equal(cs.setCritical(owner('task', 'adhoc-a-1'), dir, NOW).ok, true);
    assert.equal(cs.setCritical(owner('task', 'adhoc-b-2'), dir, NOW).ok, true);
    assert.match(cs.setCritical(owner('task', 'adhoc-c-3'), dir, NOW).error, /full \(2 of 2\)/);
    process.env.AGENT_MANAGER_CRITICAL_MAX = 'many';
    assert.equal(cs.setCritical(owner('task', 'adhoc-c-3'), dir, NOW).ok, true);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_CRITICAL_MAX; else process.env.AGENT_MANAGER_CRITICAL_MAX = prev;
  }
}));

test('an old single-slot file reads as a list of one, and a reader of the old shape sees the first item of a list', () => withInstances((dir) => {
  const file = path.join(dir, cs.FILE_NAME);
  fs.writeFileSync(file, JSON.stringify({ type: 'feature', id: 'feature-a', setAt: null, setBy: 'owner' }));
  assert.deepEqual(cs.readCriticalList(dir), [{ type: 'feature', id: 'feature-a', setAt: null, setBy: 'owner' }]);
  assert.equal(cs.setCritical(owner('task', 'adhoc-b-2'), dir, NOW).ok, true);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([stored.type, stored.id, ids(stored.items)], ['feature', 'feature-a', ['feature-a', 'adhoc-b-2']]);
}));

test('only the owner adds: any other setBy is recorded as a suggestion and not added; the same request is recorded once', () => withInstances((dir) => {
  for (const setBy of [undefined, 'owner', 'Feature Forge page', 'load-spike trigger', 'owner']) {
    const r = cs.setCritical({ type: 'task', id: 'adhoc-s-1', setBy }, dir, NOW);
    assert.deepEqual([r.ok, r.refused, r.suggested], [false, true, true], String(setBy));
    assert.match(r.error, /recorded as a suggestion and was not added/);
  }
  assert.deepEqual(cs.readCriticalList(dir), []);
  cs.setCritical({ type: 'feature', id: 'feature-s', setBy: 'a session' }, dir, NOW);
  assert.deepEqual(cs.readSuggestions(dir).map((s) => [s.id, s.setBy]), [['adhoc-s-1', 'owner'], ['feature-s', 'a session']]);
  assert.equal(cs.setCritical(owner('task', 'adhoc-s-1'), dir, NOW).ok, true);
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-s-1']);
}));

// Three one-token mutants of src/critical-state.js, each with its own test. Every test here sets AGENT_MANAGER_CRITICAL_STATE_DIR to a temp dir.
function withSlotDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-state-mut-'));
  const prev = process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;
  process.env.AGENT_MANAGER_CRITICAL_STATE_DIR = dir;
  try { return fn(dir); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR; else process.env.AGENT_MANAGER_CRITICAL_STATE_DIR = prev; }
}

// Load-spike exception (critical-state.js setCritical: `state.setBy === LOAD_SPIKE && type === 'task'`): the load-spike trigger may add a TASK, never a feature.
test('load-spike exception: its task is added; its feature is only suggested', () => withSlotDir((dir) => {
  assert.equal(cs.setCritical({ type: 'task', id: 'adhoc-ls-1', setBy: 'load-spike-trigger' }, dir, NOW).ok, true);
  const f = cs.setCritical({ type: 'feature', id: 'feature-ls-2', setBy: 'load-spike-trigger' }, dir, NOW);
  assert.deepEqual([f.ok, f.refused, f.suggested], [false, true, true]);
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-ls-1']);
  assert.deepEqual(cs.readSuggestions(dir).map((s) => s.id), ['feature-ls-2']);
}));

// Refused add on a full list (critical-state.js setCritical refusal): the refusal names every listed id and the list file's bytes do not change.
test('a refused add on a full list leaves the list file text unchanged', () => withSlotDir((dir) => {
  const prev = process.env.AGENT_MANAGER_CRITICAL_MAX;
  delete process.env.AGENT_MANAGER_CRITICAL_MAX;
  try {
    for (let i = 1; i <= 5; i++) assert.equal(cs.setCritical(owner('task', `adhoc-bytes-${i}`), dir, NOW).ok, true, `add ${i}`);
    const file = path.join(dir, cs.FILE_NAME);
    const before = fs.readFileSync(file, 'utf8');
    const r = cs.setCritical(owner('task', 'adhoc-bytes-6'), dir, NOW);
    assert.deepEqual([r.ok, r.refused], [false, true]);
    for (let i = 1; i <= 5; i++) assert.match(r.error, new RegExp(`adhoc-bytes-${i}\\b`));
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'the list file text is unchanged');
  } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_CRITICAL_MAX; else process.env.AGENT_MANAGER_CRITICAL_MAX = prev; }
}));

// Owner gate (critical-state.js setCritical: `state.setBy !== OWNER`): a request from anyone but the owner never joins the list, even with room.
test('owner gate: a non-owner request is not added while the list has room; the owner\'s is added', () => withSlotDir((dir) => {
  const r = cs.setCritical({ type: 'task', id: 'adhoc-gate-1', setBy: 'a session' }, dir, NOW);
  assert.deepEqual([r.ok, r.refused, r.suggested], [false, true, true]);
  assert.deepEqual(ids(cs.readCriticalList(dir)), []);
  assert.deepEqual(cs.readSuggestions(dir).map((s) => s.id), ['adhoc-gate-1']);
  assert.equal(cs.setCritical(owner('task', 'adhoc-gate-2'), dir, NOW).ok, true);
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-gate-2']);
}));

// Cap (critical-state.js DEFAULT_MAX = 5): the fifth item is accepted, the sixth is refused with the list unchanged.
test('cap boundary: with no AGENT_MANAGER_CRITICAL_MAX the fifth add is accepted and the sixth is refused', () => withSlotDir((dir) => {
  const prev = process.env.AGENT_MANAGER_CRITICAL_MAX;
  delete process.env.AGENT_MANAGER_CRITICAL_MAX;
  try {
    for (let i = 1; i <= 5; i++) assert.equal(cs.setCritical(owner('task', `adhoc-cap-${i}`), dir, NOW).ok, true, `add ${i}`);
    const before = cs.readCriticalList(dir);
    assert.equal(before.length, 5);
    const r = cs.setCritical(owner('task', 'adhoc-cap-6'), dir, NOW);
    assert.deepEqual([r.ok, r.refused], [false, true]);
    assert.deepEqual(cs.readCriticalList(dir), before, 'a refused sixth leaves the five unchanged');
  } finally { if (prev !== undefined) process.env.AGENT_MANAGER_CRITICAL_MAX = prev; }
}));

// Refusal message (critical-state.js setCritical refusal text): a full list's refusal names every listed item, not only the first.
test('refusal message names every listed item when the list is full', () => withSlotDir((dir) => {
  const prev = process.env.AGENT_MANAGER_CRITICAL_MAX;
  process.env.AGENT_MANAGER_CRITICAL_MAX = '2';
  try {
    assert.equal(cs.setCritical(owner('task', 'adhoc-r-1'), dir, NOW).ok, true);
    assert.equal(cs.setCritical(owner('feature', 'feature-r-2'), dir, NOW).ok, true);
    const r = cs.setCritical(owner('task', 'adhoc-r-3'), dir, NOW);
    assert.equal(r.refused, true);
    assert.match(r.error, /full \(2 of 2\)/);
    assert.match(r.error, /task adhoc-r-1 \(set /, 'the first listed item is named');
    assert.match(r.error, /feature feature-r-2 \(set /, 'the second listed item is named');
    assert.match(r.error, /Clear one first\./);
  } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_CRITICAL_MAX; else process.env.AGENT_MANAGER_CRITICAL_MAX = prev; }
}));

test('isCritical takes the list: a task covered by any item counts', () => {
  const list = [{ type: 'task', id: 'adhoc-a-1' }, { type: 'feature', id: 'feature-b' }];
  assert.equal(cs.isCritical({ id: 'adhoc-a-1' }, list), true);
  assert.equal(cs.isCritical({ id: 'x', featureSlug: 'feature-b' }, list), true);
  assert.equal(cs.isCritical({ id: 'y' }, list), false);
  assert.equal(cs.isCritical({ id: 'y' }, []), false);
});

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

test('a slot write with no explicit directory throws and leaves the slot file unchanged', () => withInstances((dir) => {
  cs.setCritical(owner('task', 'adhoc-keep-1'), dir, NOW);
  const file = path.join(dir, cs.FILE_NAME);
  const before = fs.readFileSync(file);
  assert.throws(() => cs.setCritical(owner('task', 'adhoc-new-2'), undefined, NOW), /explicit slot dir/);
  assert.throws(() => cs.clearCritical(undefined, 'adhoc-keep-1'), /explicit slot dir/);
  assert.throws(() => cs.clearIfTaskFinished(cs.readCritical(dir), dir, undefined), /explicit slot dir/);
  assert.deepEqual(fs.readFileSync(file), before);
}));

test('setCritical, clearCritical and clearIfTaskFinished each add exactly one log line with pid, prevId, newId and setBy', () => withInstances((dir) => {
  const log = path.join(dir, 'instances', 'critical-slot-changes.log');
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  const newLines = (before) => lines().slice(before).map((l) => JSON.parse(l));
  const check = (entry, expected) => assert.deepEqual([entry.pid, entry.prevId, entry.newId, entry.setBy], [process.pid, ...expected]);
  let n = lines().length;
  cs.setCritical(owner('task', 'adhoc-log-1'), dir, NOW);
  let got = newLines(n);
  assert.equal(got.length, 1);
  check(got[0], [null, 'adhoc-log-1', 'operator-ui']);

  n = lines().length;
  assert.equal(cs.clearCritical(dir, 'adhoc-log-1').cleared.id, 'adhoc-log-1');
  got = newLines(n);
  assert.equal(got.length, 1);
  check(got[0], ['adhoc-log-1', null, null]);

  n = lines().length;
  assert.equal(cs.clearCritical(dir, 'adhoc-log-1').cleared, null);
  assert.equal(lines().length, n, 'a clear that removes nothing is not logged');

  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-log-pipe-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'done'), { recursive: true });
  cs.setCritical(owner('task', 'adhoc-log-2'), dir, NOW);
  fs.writeFileSync(path.join(pipe, 'queue', 'done', 'adhoc-log-2.json'), JSON.stringify({ mergedAt: '2026-12-19T00:00:00Z' }));
  n = lines().length;
  assert.equal(cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir), true);
  got = newLines(n);
  assert.equal(got.length, 1);
  check(got[0], ['adhoc-log-2', null, null]);
}));

// criticalTaskIsWorkable: every fixture is a temp pipeline dir; the live pipeline is never read.
function taskFixture(files) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-workable-'));
  for (const [folder, id, record] of files) {
    fs.mkdirSync(path.join(pipe, 'queue', folder), { recursive: true });
    fs.writeFileSync(path.join(pipe, 'queue', folder, `${id}.json`), typeof record === 'string' ? record : JSON.stringify(record));
  }
  return pipe;
}
const CRIT = { type: 'task', id: 'adhoc-crit-1' };
for (const folder of ['blocked', 'done', 'approved', 'drafting']) {
  test(`criticalTaskIsWorkable: a critical task in queue/${folder} is not workable`, () => {
    const pipe = taskFixture([[folder, 'adhoc-crit-1', { id: 'adhoc-crit-1' }]]);
    assert.deepEqual(cs.criticalTaskIsWorkable(pipe, CRIT), { workable: false, reason: 'not-workable' });
  });
}
for (const folder of ['pending', 'adhoc', 'review']) {
  test(`criticalTaskIsWorkable: a free critical task in queue/${folder} is workable`, () => {
    const pipe = taskFixture([[folder, 'adhoc-crit-1', { id: 'adhoc-crit-1' }]]);
    assert.deepEqual(cs.criticalTaskIsWorkable(pipe, CRIT), { workable: true, reason: 'workable' });
  });
}
for (const [label, extra] of [['leased', { leasedTo: 'node-2' }], ['held', { hold: { active: true, id: 'adhoc-crit-1' } }]]) {
  test(`criticalTaskIsWorkable: a ${label} critical task in queue/pending is not workable`, () => {
    const pipe = taskFixture([['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', ...extra }]]);
    assert.deepEqual(cs.criticalTaskIsWorkable(pipe, CRIT), { workable: false, reason: 'not-workable' });
  });
}
test('criticalTaskIsWorkable: a blocked critical task whose dependsOn task is in queue/pending is workable', () => {
  const pipe = taskFixture([
    ['blocked', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['adhoc-dep-1'] }],
    ['pending', 'adhoc-dep-1', { id: 'adhoc-dep-1' }],
  ]);
  assert.deepEqual(cs.criticalTaskIsWorkable(pipe, CRIT), { workable: true, reason: 'workable' });
});
for (const [name, files, reason] of [
  ['a hold that is over does not count', [['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', hold: { active: false, id: 'adhoc-crit-1' } }]], 'workable'],
  ['its dependency is merged', [['adhoc', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['d1'] }], ['done', 'd1', { id: 'd1', mergedAt: '2026-01-01T00:00:00Z', terminalDisposition: 'merged' }]], 'workable'],
  ['its dependency is done but not merged', [['adhoc', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['d1'] }], ['done', 'd1', { id: 'd1', history: [{ stage: 'pending-merge' }] }]], 'not-workable'],
  ['its dependency is free in adhoc', [['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['d1'] }], ['adhoc', 'd1', { id: 'd1' }]], 'workable'],
  ['the free task is two steps down', [['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['d1'] }], ['adhoc', 'd1', { id: 'd1', dependsOn: ['d2'] }], ['pending', 'd2', { id: 'd2' }]], 'workable'],
  ['its dependency is being drafted', [['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['d1'] }], ['drafting', 'd1', { id: 'd1' }]], 'not-workable'],
  ['its dependency is lent to another node', [['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['d1'] }], ['pending', 'd1', { id: 'd1', leasedTo: 'node-2' }]], 'not-workable'],
  ['a circle ends', [['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['d1'] }], ['pending', 'd1', { id: 'd1', dependsOn: ['adhoc-crit-1'] }]], 'not-workable'],
  ['its dependency cannot be read', [['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', dependsOn: ['d1'] }], ['pending', 'd1', '{broken']], 'unreadable'],
]) {
  test(`criticalTaskIsWorkable: ${name} -> ${reason}`, () => {
    assert.deepEqual(cs.criticalTaskIsWorkable(taskFixture(files), CRIT), { workable: reason === 'workable', reason });
  });
}
test('criticalTaskIsWorkable: an unreadable critical record gives reason unreadable', () => {
  const pipe = taskFixture([['pending', 'adhoc-crit-1', '{broken']]);
  assert.deepEqual(cs.criticalTaskIsWorkable(pipe, CRIT), { workable: false, reason: 'unreadable' });
});
test('criticalTaskIsWorkable: a damaged critical-state file gives reason unreadable', () => withInstances((dir) => {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-pipe-'));
  fs.writeFileSync(path.join(dir, cs.FILE_NAME), '{broken');
  assert.deepEqual(cs.criticalTaskIsWorkable(pipe, 'adhoc-x-1'), { workable: false, reason: 'unreadable' });
}));
test('criticalTaskIsWorkable: a task in no queue folder is not workable', () => {
  const pipe = taskFixture([]);
  assert.deepEqual(cs.criticalTaskIsWorkable(pipe, CRIT), { workable: false, reason: 'not-workable' });
});

// isHeld reads only leasedTo and an active hold of this task. leasedBy, leaseUntil and held are not fields any writer sets, so they never hold a task.
for (const extra of [{ leasedBy: 'node-2' }, { leaseUntil: '2099-01-01T00:00:00Z' }, { held: true }]) {
  test(`criticalTaskIsWorkable: a critical task with only ${Object.keys(extra)[0]} set is workable`, () => {
    const pipe = taskFixture([['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', ...extra }]]);
    assert.deepEqual(cs.criticalTaskIsWorkable(pipe, CRIT), { workable: true, reason: 'workable' });
  });
}
test('criticalTaskIsWorkable: an active hold on a different task does not hold this one', () => {
  const pipe = taskFixture([['pending', 'adhoc-crit-1', { id: 'adhoc-crit-1', hold: { active: true, id: 'adhoc-other-1' } }]]);
  assert.deepEqual(cs.criticalTaskIsWorkable(pipe, CRIT), { workable: true, reason: 'workable' });
});

test('compareCritical: critical first, no difference otherwise', () => {
  assert.deepEqual([cs.compareCritical(true, false), cs.compareCritical(false, true), cs.compareCritical(true, true), cs.compareCritical(false, false)], [-1, 1, 0, 0]);
});

// A pipeline with the given queue records, and a Feature Forge features folder with the given checklists.
function finishFixture(files, checklists = {}) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-pipe-'));
  const features = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-pipe-features-'));
  fs.mkdirSync(path.join(pipe, 'queue', 'done'), { recursive: true });
  const write = (rel, record) => {
    fs.mkdirSync(path.dirname(path.join(pipe, 'queue', rel)), { recursive: true });
    fs.writeFileSync(path.join(pipe, 'queue', `${rel}.json`), JSON.stringify(record));
  };
  const list = (slug, lines) => {
    fs.mkdirSync(path.join(features, slug), { recursive: true });
    fs.writeFileSync(path.join(features, slug, 'checklist.md'), `# Checklist: ${slug}\n\n${lines.join('\n')}\n`);
  };
  for (const [rel, record] of Object.entries(files)) write(rel, record);
  for (const [slug, lines] of Object.entries(checklists)) list(slug, lines);
  return { pipe, features, write, list, remove: (rel) => fs.unlinkSync(path.join(pipe, 'queue', `${rel}.json`)) };
}
function withFeatures(dir, fn) {
  const prev = process.env.AGENT_MANAGER_FEATURES_DIR;
  process.env.AGENT_MANAGER_FEATURES_DIR = dir;
  try { return fn(); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_FEATURES_DIR; else process.env.AGENT_MANAGER_FEATURES_DIR = prev; }
}
const tick = (dir, pipe) => cs.clearIfTaskFinished(cs.readCritical(dir), pipe, dir);
const item = (ticked, n, id) => `- [${ticked ? 'x' : ' '}] FF-${n} step <!-- task: ${id} premium: true -->`;

test('a task item leaves once merged; unmerged, open or unknown ones stay, and other items are kept', () => withInstances((dir) => {
  const f = finishFixture({ 'pending/adhoc-u-1': {} });
  for (const id of ['adhoc-u-1', 'adhoc-m-2', 'adhoc-k-3']) cs.setCritical(owner('task', id), dir, NOW);
  assert.equal(tick(dir, f.pipe), false);
  f.remove('pending/adhoc-u-1');
  f.write('done/adhoc-u-1', { rawDiff: 'x', terminalDisposition: 'pending-merge' });
  f.write('done/adhoc-m-2', { rawDiff: 'x', mergedAt: '2026-12-19T00:00:00Z' });
  assert.equal(tick(dir, f.pipe), false, 'the held first item is not merged');
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-u-1', 'adhoc-k-3'], 'a later item that is merged left on the same tick');
  f.write('done/adhoc-u-1', { rawDiff: 'x', stacked: { branch: 'agent/x' } });
  assert.equal(tick(dir, f.pipe), false, 'a piece on a shared branch is not merged');
  f.write('done/adhoc-u-1', { mergedAt: '2026-12-19T00:00:00Z' });
  f.write('blocked/adhoc-u-1', {});
  assert.equal(tick(dir, f.pipe), false, 'a copy still in an open folder keeps it');
  f.remove('blocked/adhoc-u-1');
  assert.equal(tick(dir, f.pipe), true);
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-k-3']);
  f.write('done/_archived/2026-12/adhoc-k-3', { terminalDisposition: 'applied-direct' });
  assert.equal(tick(dir, f.pipe), true);
  assert.deepEqual(cs.readCriticalList(dir), []);
  cs.setCritical(owner('task', 'adhoc-z-4'), dir, NOW);
  f.write('done/_archived_no_action/adhoc-z-4', {});
  assert.equal(tick(dir, f.pipe), true, 'archived with no action: nothing is left to merge');
  assert.equal(cs.clearIfTaskFinished(null, f.pipe, dir), false);
}));

test('a feature item leaves only when each task is finished and merged: unmerged, part-finished and merged', () => withInstances((dir) => {
  const merged = { mergedAt: '2026-12-19T00:00:00Z' };
  const f = finishFixture({ 'done/adhoc-ff-1': merged, 'done/adhoc-ff-2': { rawDiff: 'x', terminalDisposition: 'pending-merge' } },
    { 'feature-x': [item(true, 1, 'adhoc-ff-1'), item(false, 2, 'adhoc-ff-2')] });
  withFeatures(f.features, () => {
    cs.setCritical(owner('feature', 'feature-x'), dir, NOW);
    assert.equal(tick(dir, f.pipe), false, 'an open checklist item: part-finished');
    f.list('feature-x', [item(true, 1, 'adhoc-ff-1'), '- [ ] FF-2 not filed yet <!-- premium: true deps: FF-1 -->']);
    assert.equal(tick(dir, f.pipe), false, 'an open item with no task yet: part-finished');
    f.list('feature-x', [item(true, 1, 'adhoc-ff-1'), item(true, 2, 'adhoc-ff-2')]);
    assert.equal(tick(dir, f.pipe), false, 'ticked, but one task is not merged');
    f.write('done/adhoc-ff-2', merged);
    f.write('pending/adhoc-extra', { featureSlug: 'feature-x' });
    assert.equal(tick(dir, f.pipe), false, 'another task of the feature is still waiting');
    f.remove('pending/adhoc-extra');
    f.write('blocked/HUB0001-01-piece', { parentHub: 'adhoc-hub' });
    f.write('coordinating/adhoc-hub', { featureSlug: 'feature-x' });
    assert.equal(tick(dir, f.pipe), false, 'a hub of the feature is still open');
    f.remove('coordinating/adhoc-hub');
    assert.equal(tick(dir, f.pipe), true);
    assert.deepEqual(cs.readCriticalList(dir), []);
  });
}));

test('a feature with no readable checklist, or one with no item, stays listed', () => withInstances((dir) => {
  const f = finishFixture({ 'done/feature-a': { mergedAt: '2026-12-19T00:00:00Z' } }, { 'feature-e': [] });
  withFeatures(f.features, () => {
    cs.setCritical(owner('feature', 'feature-a'), dir, NOW);
    cs.setCritical(owner('feature', 'feature-e'), dir, NOW);
    assert.equal(tick(dir, f.pipe), false);
    assert.equal(cs.readCriticalList(dir).length, 2);
  });
}));

// The replaced-or-discarded rule (critical-state.js featureKeeper): one feature item, one tick. { left, keptBy }: left = the claim tick removed it; keptBy = the
// task the status answer names for it (read before the tick).
function featureCase(files, slug, lines, store) {
  return withSlotDir((dir) => {
    const f = finishFixture(files, { [slug]: lines });
    if (store) fs.writeFileSync(path.join(f.pipe, 'queue', 'branch-verdicts.json'), JSON.stringify(store));
    return withFeatures(f.features, () => {
      cs.setCritical(owner('feature', slug), dir, NOW);
      let out = '';
      cs.cli(['status'], { out: (s) => { out += s; }, pipelineDir: f.pipe });
      const keptBy = JSON.parse(out).items[0].keptBy;
      return { left: tick(dir, f.pipe), keptBy };
    });
  });
}
const applied = (id) => [{ stage: 'applied', detail: `agent/${id} deadbeef` }];
const verdictStore = (branch, heads) => ({ [branch]: heads });

test('a ticked item whose newest verdict is discard leaves; a hold with free text only does not', () => {
  const done = { 'done/adhoc-d-1': { history: applied('adhoc-d-1'), terminalDisposition: 'pending-merge' } };
  const discard = featureCase(done, 'feature-d', [item(true, 1, 'adhoc-d-1')], verdictStore('agent/adhoc-d-1', {
    a1: { verdict: 'hold', source: 'worker', reasons: ['discard this branch'], verifiedAt: '2026-12-19T00:00:00Z' },
    b2: { verdict: 'discard', source: 'worker', reasons: ['zero unique lines'], verifiedAt: '2026-12-20T00:00:00Z' },
  }));
  assert.deepEqual([discard.left, discard.keptBy], [true, null], 'newest verdict is discard');
  const hold = featureCase(done, 'feature-h', [item(true, 1, 'adhoc-d-1')], verdictStore('agent/adhoc-d-1', {
    a1: { verdict: 'hold', source: 'manual', reasons: ['discard'], verifiedAt: '2026-12-20T00:00:00Z' },
  }));
  assert.deepEqual([hold.left, hold.keptBy], [false, 'adhoc-d-1'], 'hold free text does not release');
});

test('a ticked item whose done task is replaced: a merged replacement releases, an unmerged one keeps the feature', () => {
  const merged = featureCase({
    'done/adhoc-r-1': { links: [{ kind: 'replaced-by', taskId: 'adhoc-r-2' }], terminalDisposition: 'pending-merge' },
    'done/adhoc-r-2': { mergedAt: '2026-12-19T00:00:00Z' },
  }, 'feature-rm', [item(true, 1, 'adhoc-r-1')]);
  assert.deepEqual([merged.left, merged.keptBy], [true, null], 'replacement merged');
  const unmerged = featureCase({
    'done/adhoc-u-1': { links: [{ kind: 'replaced-by', taskId: 'adhoc-u-2' }], terminalDisposition: 'pending-merge' },
    'done/adhoc-u-2': { terminalDisposition: 'pending-merge' },
  }, 'feature-ru', [item(true, 1, 'adhoc-u-1')]);
  assert.deepEqual([unmerged.left, unmerged.keptBy], [false, 'adhoc-u-1'], 'replacement not merged: names the kept task');
});

test('a ticked item whose done task waits for its merge stays; an unticked item stays even when its task was replaced', () => {
  const waiting = featureCase({ 'done/adhoc-w-1': { terminalDisposition: 'pending-merge' } }, 'feature-w', [item(true, 1, 'adhoc-w-1')]);
  assert.deepEqual([waiting.left, waiting.keptBy], [false, 'adhoc-w-1'], 'waiting for merge');
  const unticked = featureCase({
    'done/adhoc-n-1': { links: [{ kind: 'replaced-by', taskId: 'adhoc-n-2' }], terminalDisposition: 'pending-merge' },
    'done/adhoc-n-2': { mergedAt: '2026-12-19T00:00:00Z' },
  }, 'feature-n', [item(true, 1, 'adhoc-n-1'), item(false, 2, 'adhoc-n-2')]);
  assert.equal(unticked.left, false, 'an unticked item keeps it listed');
});

test('a replaced or discarded task that sits in an open folder still keeps the feature', () => {
  const open = featureCase({
    'blocked/adhoc-o-1': { history: applied('adhoc-o-1') },
  }, 'feature-o', [item(true, 1, 'adhoc-o-1')], verdictStore('agent/adhoc-o-1', {
    a1: { verdict: 'discard', source: 'worker', reasons: ['x'], verifiedAt: '2026-12-20T00:00:00Z' },
  }));
  assert.deepEqual([open.left, open.keptBy], [false, 'adhoc-o-1']);
});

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
  assert.deepEqual(run('status'), { code: 0, out: { ok: true, critical: null, items: [], suggestions: [] } });
  const set = run('set-task', 'adhoc-five-1796000000005', '--by', 'operator-ui');
  assert.deepEqual([set.code, set.out.ok, set.out.state.setBy], [0, true, 'operator-ui']);
  const second = run('set-feature', 'feature-a');
  assert.deepEqual([second.code, second.out.suggested], [3, true]);
  assert.equal(run('status').out.critical.id, 'adhoc-five-1796000000005');
  assert.equal(run('set-feature', 'feature-a', '--by', 'operator-ui').code, 0);
  assert.equal(run('clear', 'feature-a', '--by', 'operator-ui').out.cleared.id, 'feature-a');
  assert.equal(run('clear', 'adhoc-five-1796000000005', '--by', 'operator-ui').out.cleared.id, 'adhoc-five-1796000000005');
  assert.equal(run('bogus').code, 2);
}));

test('clear with an id keeps the other items; an unknown id clears nothing and leaves the file bytes unchanged', () => withInstances((dir) => {
  for (const id of ['adhoc-a-1', 'adhoc-b-2', 'adhoc-c-3']) cs.setCritical(owner('task', id), dir, NOW);
  assert.equal(cs.clearCritical(dir, 'adhoc-b-2').cleared.id, 'adhoc-b-2');
  assert.deepEqual(ids(cs.readCriticalList(dir)), ['adhoc-a-1', 'adhoc-c-3']);
  const file = path.join(dir, cs.FILE_NAME);
  const before = fs.readFileSync(file);
  assert.deepEqual(cs.clearCritical(dir, 'no-such-id'), { ok: true, cleared: null });
  assert.deepEqual(fs.readFileSync(file), before);
}));

test('command line: clear <id> keeps the others, reports the removed one and what remains', () => withInstances((dir) => {
  const cli = path.join(__dirname, 'critical-state.js');
  const run = (...args) => { const r = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, AGENT_MANAGER_INSTANCES_DIR: dir, AGENT_MANAGER_PIPELINE_DIR: dir }, encoding: 'utf8' }); return { code: r.status, out: JSON.parse(r.stdout.trim().split('\n').pop()) }; };
  for (const id of ['adhoc-a-1', 'adhoc-b-2', 'adhoc-c-3']) assert.equal(run('set-task', id, '--by', 'operator-ui').code, 0);
  const r = run('clear', 'adhoc-b-2', '--by', 'operator-ui');
  assert.equal(r.code, 0);
  assert.deepEqual([r.out.ok, r.out.cleared.id], [true, 'adhoc-b-2']);
  assert.deepEqual(r.out.remaining.map((i) => i.id), ['adhoc-a-1', 'adhoc-c-3']);
  assert.deepEqual(run('status').out.items.map((i) => i.id), ['adhoc-a-1', 'adhoc-c-3']);
}));

test('command line: clear <id> with no pipeline folder set exits 2, names AGENT_MANAGER_PIPELINE_DIR and changes nothing', () => withInstances((dir) => {
  const cli = path.join(__dirname, 'critical-state.js');
  assert.equal(cs.setCritical(owner('task', 'adhoc-keep-1'), dir, NOW).ok, true);
  const env = { ...process.env, AGENT_MANAGER_INSTANCES_DIR: dir };
  delete env.AGENT_MANAGER_PIPELINE_DIR;
  delete env.AGENT_MANAGER_REPO_ROOT;
  const file = path.join(dir, cs.FILE_NAME);
  const before = fs.readFileSync(file);
  const r = spawnSync(process.execPath, [cli, 'clear', 'adhoc-keep-1'], { env, encoding: 'utf8' });
  assert.equal(r.status, 2);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.ok, false);
  assert.match(out.error, /AGENT_MANAGER_PIPELINE_DIR/);
  assert.deepEqual(fs.readFileSync(file), before, 'the list file is byte-for-byte unchanged');
}));

test('cli status: empty state is { ok, critical: null, items: [], suggestions: [] } with keys in that order', () => withInstances((dir) => {
  let printed = '';
  assert.equal(cs.cli(['status'], { out: (s) => { printed += s; }, pipelineDir: dir }), 0);
  const out = JSON.parse(printed);
  assert.deepEqual(out, { ok: true, critical: null, items: [], suggestions: [] });
  assert.deepEqual(Object.keys(out), ['ok', 'critical', 'items', 'suggestions']);
}));

test('cli status: every item in the order added, critical is the first one, and the suggestions', () => withInstances((dir) => {
  assert.equal(cs.setCritical(owner('task', 'adhoc-first-1'), dir, NOW).ok, true);
  assert.equal(cs.setCritical(owner('feature', 'feature-second'), dir, NOW).ok, true);
  assert.equal(cs.setCritical(owner('task', 'adhoc-third-3'), dir, NOW).ok, true);
  assert.equal(cs.setCritical({ type: 'task', id: 'adhoc-asked-4', setBy: 'a session' }, dir, NOW).suggested, true);
  let printed = '';
  assert.equal(cs.cli(['status'], { out: (s) => { printed += s; }, pipelineDir: dir }), 0);
  const out = JSON.parse(printed);
  assert.deepEqual(Object.keys(out), ['ok', 'critical', 'items', 'suggestions']);
  assert.equal(out.ok, true);
  assert.deepEqual(ids(out.items), ['adhoc-first-1', 'feature-second', 'adhoc-third-3']);
  assert.deepEqual(out.critical, out.items[0]);
  // keptBy is added for a feature item only (the task that keeps it listed, or null); the rest is the stored item.
  assert.deepEqual(out.items.map((i) => 'keptBy' in i), [false, true, false]);
  assert.deepEqual(out.items.map(({ keptBy, ...rest }) => rest), JSON.parse(JSON.stringify(cs.positionCriticalList(cs.readCriticalList(dir)))));
  assert.deepEqual(out.suggestions, JSON.parse(JSON.stringify(cs.readSuggestions(dir))));
  assert.deepEqual(ids(out.suggestions), ['adhoc-asked-4']);
  assert.equal(out.suggestions[0].setBy, 'a session');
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
    const r = cs.setCritical({ type: 'task', id: 'adhoc-shared-1796000000009', setBy: 'operator-ui' }, a, NOW);
    assert.equal(r.ok, true);
    process.env.AGENT_MANAGER_INSTANCES_DIR = path.join(b, 'instances');   // a lane whose home is project B
    assert.deepEqual(cs.readCritical(b), r.state, 'project B sees the slot set from A');
    assert.equal(fs.existsSync(path.join(shared, cs.FILE_NAME)), true, 'the one file is in the shared dir');
    assert.equal(fs.existsSync(path.join(a, 'instances', cs.FILE_NAME)), false, 'nothing per project');
    assert.equal(cs.setCritical({ type: 'task', id: 'adhoc-shared-1796000000009', setBy: 'operator-ui' }, b, NOW).unchanged, true, 'B reads the same list');
    assert.deepEqual(cs.clearCritical(b, r.state.id), { ok: true, cleared: r.state });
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
  assert.equal(run(a, on, 'set-task', 'adhoc-cli-shared-1796000000011', '--by', 'operator-ui').ok, true);
  assert.equal(run(b, on, 'status').critical.id, 'adhoc-cli-shared-1796000000011');
  assert.equal(run(b, on, 'clear', 'adhoc-cli-shared-1796000000011').cleared.id, 'adhoc-cli-shared-1796000000011');
  assert.equal(run(a, on, 'status').critical, null);
  const off = { AGENT_MANAGER_CRITICAL_STATE_DIR: '' };
  assert.equal(run(a, off, 'set-task', 'adhoc-cli-a-only-1796000000012', '--by', 'operator-ui').ok, true);
  assert.equal(run(b, off, 'status').critical, null, 'unset: project B does not see project A slot');
  assert.equal(run(a, off, 'status').critical.id, 'adhoc-cli-a-only-1796000000012');
  assert.equal(fs.existsSync(path.join(a, 'instances', cs.FILE_NAME)), true, 'unset: the old per-project file');
});

test('suggestions live outside the heartbeat json files; a file in the old place is read and carried into the new one, never edited', () => withInstances((dir) => {
  const legacy = path.join(dir, 'critical-suggestions.json');
  fs.writeFileSync(legacy, JSON.stringify([{ type: 'task', id: 'adhoc-old-1', setAt: '2026-12-20T21:52:00.000Z', setBy: 'a session' }]));
  const before = fs.readFileSync(legacy, 'utf8');
  assert.deepEqual(cs.readSuggestions(dir).map((s) => s.id), ['adhoc-old-1'], 'read from the old place');
  cs.setCritical({ type: 'feature', id: 'feature-new', setBy: 'a session' }, dir, NOW);
  assert.deepEqual(cs.readSuggestions(dir).map((s) => s.id), ['adhoc-old-1', 'feature-new'], 'nothing lost');
  cs.setCritical({ type: 'task', id: 'adhoc-old-1', setBy: 'a session' }, dir, NOW);
  assert.equal(cs.readSuggestions(dir).filter((s) => s.id === 'adhoc-old-1').length, 1, 'an item in both places is listed once');
  assert.equal(fs.readFileSync(legacy, 'utf8'), before, 'the old file is untouched');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.json')), ['critical-suggestions.json'], 'only the old file is left among the heartbeat json files');
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-state-'));
  process.env.AGENT_MANAGER_INSTANCES_DIR = fresh;
  cs.setCritical({ type: 'task', id: 'adhoc-z-9', setBy: 'a session' }, fresh, NOW);
  assert.deepEqual(fs.readdirSync(fresh).filter((f) => f.endsWith('.json')), [], 'a new suggestion adds no *.json beside the heartbeats');
  assert.deepEqual(cs.readSuggestions(fresh).map((s) => s.id), ['adhoc-z-9']);
}));
