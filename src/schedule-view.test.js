'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Temp HOME and temp registry; "is the scheduler alive" is a fake.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { view, cadenceText } = require('./schedule-view');
const { createLedger } = require('./schedule-ledger');

const T0 = Date.UTC(2026, 11, 14, 12);
const entries = [
  { id: 'daily', cadence: { every: { interval: 'P1D' } }, job: { 'run-command': { command: 'node', args: ['scripts/x.js'] } } },
  { id: 'clock', cadence: { at: { time: '02:00', weekday: 7 } }, job: { 'queue-task': { pipeline: 'demo' } } },
  { id: 'polling', cadence: { every: { interval: 'PT1M' } }, job: { 'run-command': { command: 'x' } }, replaceWith: 'a file trigger' },
];

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-view-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const schedulePath = path.join(home, 'schedule.json');
  fs.writeFileSync(schedulePath, JSON.stringify({ entries }));
  const env = { HOME: home };
  return { home, env, schedulePath, ledger: createLedger({ env, now: () => T0 }), view: (now = T0, alive = () => false) => view({ env, schedulePath, now, alive }) };
}

test('one row per entry with next due, last run, result and failures; interval entries are the polls remaining', (t) => {
  const s = setup(t);
  s.ledger.setSchedule('daily', { nextDueAt: T0 + 1000 });
  s.ledger.markStarted('daily');
  s.ledger.markFinished('daily', { ok: false, error: 'exit 1: no' });
  s.ledger.setSchedule('clock', { configError: 'refused: x.timer is enabled' });
  const v = s.view();
  assert.deepEqual(v.entries.map((e) => [e.id, e.cadence, e.job]), [
    ['daily', 'every P1D', 'node scripts/x.js'], ['clock', 'weekly, day 7 at 02:00', 'files a task in demo'], ['polling', 'every PT1M', 'x']]);
  const [daily, clock, polling] = v.entries;
  assert.deepEqual([daily.lastRunAt, daily.lastResult, daily.consecutiveFailures, daily.lastError, daily.nextDueAt],
    [new Date(T0).toISOString(), 'error', 1, 'exit 1: no', new Date(T0 + 1000).toISOString()]);
  assert.equal(clock.problem, 'refused: x.timer is enabled');
  assert.deepEqual([polling.lastRunAt, polling.lastResult, polling.nextDueAt, polling.overdueSince], [null, null, null, null]);
  assert.deepEqual(v.polls, [{ id: 'daily', interval: 'P1D', replaceWith: 'none yet' }, { id: 'polling', interval: 'PT1M', replaceWith: 'a file trigger' }]);
  assert.deepEqual(v.errors, []);
});

test('the overdue flag follows the watchdog rule, and the scheduler state is shown', (t) => {
  const s = setup(t);
  s.ledger.setSchedule('daily', { nextDueAt: T0 });
  assert.equal(s.view(T0 + 14 * 60000).entries[0].overdueSince, null);
  assert.equal(s.view(T0 + 16 * 60000).entries[0].overdueSince, new Date(T0).toISOString());
  assert.equal(s.view().schedulerRunning, false);
  const pids = path.join(s.home, '.local', 'state', 'agent-manager', 'pids');
  fs.mkdirSync(pids, { recursive: true });
  fs.writeFileSync(path.join(pids, 'drain-scheduler.pid'), '42');
  assert.equal(s.view(T0, (pid) => pid === 42).schedulerRunning, true);
  assert.equal(s.view(T0, () => false).schedulerRunning, false, 'a pid file of a dead process');
});

test('a damaged ledger or registry is said, and nothing is moved or written', (t) => {
  const s = setup(t);
  fs.mkdirSync(path.dirname(s.ledger.file), { recursive: true });
  fs.writeFileSync(s.ledger.file, '{oops');
  assert.match(s.view().errors[0], /run ledger cannot be read/);
  assert.equal(fs.readFileSync(s.ledger.file, 'utf8'), '{oops');
  fs.writeFileSync(s.schedulePath, 'nope');
  const v = s.view();
  assert.match(v.errors[0], /invalid JSON/);
  assert.deepEqual(v.entries, []);
  assert.deepEqual(fs.readdirSync(path.dirname(s.ledger.file)), ['schedule-ledger.json']);
});

test('a daily clock time and a named rule are said in words', () => {
  assert.equal(cadenceText({ at: { time: '02:00' } }), 'daily at 02:00');
  assert.equal(cadenceText({ rule: { name: 'x' } }), 'rule x');
});

test('the command prints the view as JSON', (t) => {
  const s = setup(t);
  const r = spawnSync(process.execPath, [path.join(__dirname, 'schedule-view.js')], { env: { PATH: process.env.PATH, HOME: s.home, SCHEDULE_PATH: s.schedulePath }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).entries.length, 3);
});
