'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Temp HOME, temp registry and ledger; notifications are a collected list and "is the scheduler alive" is a fake.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { check, graceMs, watchStatePath } = require('./schedule-watch');
const { createLedger } = require('./schedule-ledger');

const MIN = 60000;
const T0 = Date.UTC(2026, 11, 14, 12);
const job = (id) => ({ id, cadence: { every: { interval: 'P1D' } }, job: { 'run-command': { command: 'node' } } });

function setup(t, ids = ['a']) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-watch-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const schedulePath = path.join(home, 'schedule.json');
  fs.writeFileSync(schedulePath, JSON.stringify({ entries: ids.map(job) }));
  const env = { HOME: home };
  const clock = { ms: T0 };
  const ledger = createLedger({ env, now: () => clock.ms });
  const pids = path.join(home, '.local', 'state', 'agent-manager', 'pids');
  fs.mkdirSync(pids, { recursive: true });
  fs.writeFileSync(path.join(pids, 'drain-scheduler.pid'), '4242');
  const w = { env, ledger, clock, sent: [], up: true, answer: { sent: true, reason: 'sent' } };
  w.check = (now = clock.ms) => check({ env, now, schedulePath, alive: (pid) => w.up && pid === 4242, notify: async (m) => { w.sent.push(m); return w.answer; }, log: () => {} });
  w.titles = () => w.sent.map((m) => m.title);
  return w;
}

test('a job is flagged overdue only past the grace period, is told once, and again for a later due time', async (t) => {
  const w = setup(t);
  w.ledger.setSchedule('a', { nextDueAt: T0 });
  assert.deepEqual((await w.check(T0 + 15 * MIN)).flags, {});
  assert.deepEqual((await w.check(T0 + 16 * MIN)).flags.a, { overdueSince: new Date(T0).toISOString() });
  await w.check(T0 + 60 * MIN);
  await w.check(T0 + 61 * MIN);
  assert.deepEqual(w.titles(), ['Scheduled job a is overdue']);
  w.ledger.setSchedule('a', { nextDueAt: T0 + 100 * MIN });
  assert.deepEqual((await w.check(T0 + 101 * MIN)).flags, {});
  await w.check(T0 + 130 * MIN);
  assert.equal(w.sent.length, 2);
});

test('a later due time that is missed too is told again, with no on-time look in between', async (t) => {
  const w = setup(t);
  w.ledger.setSchedule('a', { nextDueAt: T0 });
  await w.check(T0 + 20 * MIN);
  w.ledger.setSchedule('a', { nextDueAt: T0 + 30 * MIN });
  await w.check(T0 + 90 * MIN);
  assert.equal(w.sent.length, 2);
});

test('a running job is not overdue, and a job that has never had a due time is not flagged', async (t) => {
  const w = setup(t, ['a', 'never']);
  w.ledger.markStarted('a');
  w.ledger.setSchedule('a', { nextDueAt: T0 });
  assert.deepEqual((await w.check(T0 + 90 * MIN)).flags, {});
});

test('one failure is quiet, two in a row are told once, and a success ends the streak', async (t) => {
  const w = setup(t);
  const fail = () => { w.ledger.markStarted('a'); w.ledger.markFinished('a', { ok: false, error: 'exit 1: no' }); };
  fail();
  await w.check();
  assert.equal(w.sent.length, 0);
  fail();
  await w.check();
  fail();
  await w.check();
  assert.deepEqual(w.titles(), ['Scheduled job a keeps failing']);
  assert.match(w.sent[0].text, /^2 failures in a row\. Last: exit 1: no$/);
  assert.equal(w.sent[0].level, 'urgent');
  w.ledger.markStarted('a');
  w.ledger.markFinished('a', { ok: true });
  assert.deepEqual((await w.check()).flags, {});
  fail();
  fail();
  await w.check();
  assert.equal(w.sent.length, 2);
});

test('a refused or unreadable entry is told once, and again when the reason changes', async (t) => {
  const w = setup(t);
  w.ledger.setSchedule('a', { configError: 'refused: x.timer is still enabled' });
  await w.check();
  await w.check();
  w.ledger.setSchedule('a', { configError: 'unknown rule "y"' });
  await w.check();
  assert.deepEqual(w.sent.map((m) => m.text), ['refused: x.timer is still enabled', 'unknown rule "y"']);
});

test('a scheduler that stays down past the grace period is told once', async (t) => {
  const w = setup(t);
  w.up = false;
  await w.check(T0);
  await w.check(T0 + 15 * MIN);
  assert.equal(w.sent.length, 0);
  await w.check(T0 + 16 * MIN);
  await w.check(T0 + 40 * MIN);
  assert.deepEqual(w.titles(), ['The scheduler is not running']);
  w.up = true;
  assert.equal((await w.check(T0 + 41 * MIN)).schedulerDownSince, null);
});

test('a message that was not delivered is sent again at the next look', async (t) => {
  const w = setup(t);
  w.ledger.setSchedule('a', { configError: 'x' });
  w.answer = { sent: false, reason: 'error' };
  await w.check();
  w.answer = { sent: true, reason: 'sent' };
  await w.check();
  await w.check();
  assert.equal(w.sent.length, 2);
});

test('entries no longer in the registry are not flagged, and the flags are stored for the view', async (t) => {
  const w = setup(t);
  w.ledger.setSchedule('removed', { configError: 'old' });
  w.ledger.setSchedule('a', { configError: 'x' });
  await w.check();
  const stored = JSON.parse(fs.readFileSync(watchStatePath(w.env), 'utf8'));
  assert.deepEqual(Object.keys(stored.flags), ['a']);
});

test('the grace period is 15 minutes unless set', () => {
  assert.equal(graceMs({}), 15 * MIN);
  assert.equal(graceMs({ AGENT_MANAGER_SCHEDULE_GRACE_MINUTES: '5' }), 5 * MIN);
  for (const bad of ['x', '0', '-5']) assert.equal(graceMs({ AGENT_MANAGER_SCHEDULE_GRACE_MINUTES: bad }), 15 * MIN, bad);
});
