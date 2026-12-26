'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Every test uses its own temp ledger file and a fake process table, so nothing live is read or written and no process is signalled.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createLedger, defaultLedgerPath, processStart, INTERRUPTED, MAX_ERROR_CHARS } = require('./schedule-ledger');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state', 'schedule-ledger.json');
  const clock = { ms: Date.UTC(2026, 11, 14, 12) };
  const procs = new Map();
  const corrupt = [];
  const ledger = createLedger({ file, now: () => clock.ms, startOf: (pid) => procs.get(pid) || null, onCorrupt: (c) => corrupt.push(c) });
  return { dir, file, clock, procs, corrupt, ledger, rec: (id) => JSON.parse(fs.readFileSync(file, 'utf8')).entries[id] };
}
const iso = (ms) => new Date(ms).toISOString();

test('the default file is machine state under HOME, and the env can move it', () => {
  assert.equal(defaultLedgerPath({ HOME: '/h' }), '/h/.local/state/agent-manager/schedule-ledger.json');
  assert.equal(defaultLedgerPath({ HOME: '/h', AGENT_MANAGER_SCHEDULE_LEDGER: '/x/l.json' }), '/x/l.json');
});

test('a run records when it ran, its result and the consecutive failures', (t) => {
  const s = setup(t);
  assert.equal(s.ledger.markStarted('a', { missedCount: 2 }), true);
  const start = s.clock.ms;
  assert.equal(s.rec('a').running, true);
  assert.equal(s.rec('a').lastRunAt, iso(start));
  assert.equal(s.rec('a').missedCount, 2);
  s.clock.ms += 5000;
  s.ledger.markFinished('a', { ok: false, error: 'exit 1' });
  assert.deepEqual(
    [s.rec('a').running, s.rec('a').lastResult, s.rec('a').lastError, s.rec('a').consecutiveFailures, s.rec('a').lastFinishedAt],
    [false, 'error', 'exit 1', 1, iso(start + 5000)],
  );
  s.ledger.markStarted('a');
  s.ledger.markFinished('a', { ok: false, error: 'exit 2' });
  assert.equal(s.rec('a').consecutiveFailures, 2);
  s.ledger.markStarted('a');
  s.ledger.markFinished('a', { ok: true });
  assert.deepEqual([s.rec('a').lastResult, s.rec('a').lastError, s.rec('a').consecutiveFailures], ['ok', null, 0]);
});

test('a job still running is skipped: not started again, the occurrence is used up, the result is untouched', (t) => {
  const s = setup(t);
  s.procs.set(77, '900');
  s.ledger.markStarted('a');
  s.ledger.setPid('a', 77);
  const start = s.clock.ms;
  s.clock.ms += 60000;
  assert.equal(s.ledger.markStarted('a'), false);
  const rec = s.rec('a');
  assert.deepEqual([rec.running, rec.lastRunAt, rec.scheduledFrom, rec.skippedAt, rec.skippedCount, rec.consecutiveFailures],
    [true, iso(start), iso(start + 60000), iso(start + 60000), 1, 0]);
});

test('a running mark whose process is gone, or is another process now, is an interrupted run and the job starts again', (t) => {
  for (const nowStart of [null, '901']) {
    const s = setup(t);
    s.procs.set(77, '900');
    s.ledger.markStarted('a');
    s.ledger.setPid('a', 77);
    if (nowStart === null) s.procs.delete(77);
    else s.procs.set(77, nowStart);
    assert.equal(s.ledger.markStarted('a'), true, String(nowStart));
    assert.deepEqual([s.rec('a').lastError, s.rec('a').consecutiveFailures, s.rec('a').pid], [INTERRUPTED, 1, null]);
  }
});

test('firstSeen is set once', (t) => {
  const s = setup(t);
  const first = s.ledger.ensure('a').firstSeen;
  s.clock.ms += 1000;
  assert.equal(s.ledger.ensure('a').firstSeen, first);
  assert.equal(s.ledger.ensure('b').firstSeen, iso(s.clock.ms));
});

test('a long error keeps its end', (t) => {
  const s = setup(t);
  s.ledger.markStarted('a');
  s.ledger.markFinished('a', { ok: false, error: `${'x'.repeat(2000)}THE END` });
  assert.equal(s.rec('a').lastError.length, MAX_ERROR_CHARS);
  assert.ok(s.rec('a').lastError.endsWith('THE END'));
});

test('setSchedule stores the next due time and a configuration error', (t) => {
  const s = setup(t);
  s.ledger.setSchedule('a', { nextDueAt: s.clock.ms + 1000 });
  assert.deepEqual([s.rec('a').nextDueAt, s.rec('a').configError], [iso(s.clock.ms + 1000), null]);
  s.ledger.setSchedule('a', { configError: 'unknown rule "x"' });
  assert.deepEqual([s.rec('a').nextDueAt, s.rec('a').configError], [null, 'unknown rule "x"']);
});

test('a damaged ledger is moved aside, reported, and replaced; nothing is deleted', (t) => {
  for (const bad of ['{not json', '[1]', '{"a":{}}']) {
    const s = setup(t);
    fs.mkdirSync(path.dirname(s.file), { recursive: true });
    fs.writeFileSync(s.file, bad);
    assert.equal(s.ledger.markStarted('a'), true, bad);
    assert.equal(s.corrupt.length, 1);
    assert.equal(fs.readFileSync(s.corrupt[0].aside, 'utf8'), bad);
    assert.equal(s.rec('a').running, true);
  }
});

test('processStart names a live process and answers null for one that does not exist', () => {
  assert.match(processStart(process.pid), /^\d+$/);
  assert.equal(processStart(2 ** 30), null);
});

test('processStart answers null for a process that has ended but not been reaped', async (t) => {
  // The shell starts a child that ends at once, then becomes a sleep that never collects it. Both are this test's own processes.
  const parent = spawn('sh', ['-c', 'sleep 0 & echo $!; exec sleep 5'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => parent.kill('SIGKILL'));
  const pid = Number(await new Promise((resolve) => parent.stdout.once('data', (d) => resolve(String(d).trim()))));
  const stateOf = () => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0];
  for (let i = 0; i < 200 && stateOf() !== 'Z'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(stateOf(), 'Z');
  assert.equal(processStart(pid), null);
});
