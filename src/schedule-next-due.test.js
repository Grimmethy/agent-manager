'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { intervalMs, nextAfter, dueState } = require('./schedule-next-due');

const HOUR = 3600000;
const DAY = 24 * HOUR;
// Local-time instants (the 'at' cadence is wall-clock). 2026-12-14 is a Monday.
const local = (day, h = 0, m = 0) => new Date(2026, 11, day, h, m).getTime();
const daily = { every: { interval: 'P1D' } };

test('intervalMs reads weeks, days, hours, minutes and seconds', () => {
  assert.equal(intervalMs('P1D'), DAY);
  assert.equal(intervalMs('P1W'), 7 * DAY);
  assert.equal(intervalMs('PT15M'), 15 * 60000);
  assert.equal(intervalMs('P1DT2H30M5S'), DAY + 2 * HOUR + 30 * 60000 + 5000);
});

test('intervalMs refuses a month, zero and unreadable text', () => {
  for (const bad of ['P1M', 'PT0S', 'P', 'PT', 'H2', '1D', 'daily', undefined]) assert.throws(() => intervalMs(bad), /unsupported interval/, String(bad));
});

test('at: later today, else tomorrow, strictly after', () => {
  const at = { at: { time: '06:30' } };
  assert.equal(nextAfter(at, local(14, 5)), local(14, 6, 30));
  assert.equal(nextAfter(at, local(14, 6, 30)), local(15, 6, 30));
});

test('at: the registry weekday is 1 = Monday .. 7 = Sunday, or mon..sun', () => {
  assert.equal(nextAfter({ at: { time: '02:00', weekday: 7 } }, local(14, 12)), local(20, 2));
  assert.equal(nextAfter({ at: { time: '02:00', weekday: 'sun' } }, local(14, 12)), local(20, 2));
  assert.equal(nextAfter({ at: { time: '02:00', weekday: 1 } }, local(14, 1)), local(14, 2));
  assert.equal(nextAfter({ at: { time: '02:00', weekday: 'Tue' } }, local(14, 1)), local(15, 2));
  assert.throws(() => nextAfter({ at: { time: '02:00', weekday: 8 } }, local(14, 1)), /invalid weekday/);
  assert.throws(() => nextAfter({ at: { time: '24:00' } }, local(14, 1)), /invalid time/);
});

test('every counts from the anchor, without drift', () => {
  const anchor = local(14, 9);
  assert.equal(nextAfter(daily, anchor, { anchor }), anchor + DAY);
  assert.equal(nextAfter(daily, anchor + DAY + 5 * HOUR, { anchor }), anchor + 2 * DAY);
});

test('rule: asks the named function, and refuses an unknown or a standing-still one', () => {
  const rules = { plusTwo: ({ now }) => now + 2, stuck: ({ now }) => now };
  assert.equal(nextAfter({ rule: { name: 'plusTwo' } }, 1000, { rules }), 1002);
  assert.throws(() => nextAfter({ rule: { name: 'nope' } }, 1000, { rules }), /unknown rule "nope"/);
  assert.throws(() => nextAfter({ rule: { name: 'toString' } }, 1000, { rules }), /unknown rule/);
  assert.throws(() => nextAfter({ rule: { name: 'stuck' } }, 1000, { rules }), /not later/);
});

test('never run: an interval job is due at once, a clock job waits for its first time', () => {
  const seen = local(14, 9);
  assert.deepEqual(dueState(daily, { now: seen, firstSeen: seen }), { dueAt: seen, due: true, missedCount: 0 });
  assert.deepEqual(dueState({ at: { time: '06:00' } }, { now: seen, firstSeen: seen }), { dueAt: local(15, 6), due: false, missedCount: 0 });
});

test('a job that missed several occurrences is due once, and after it runs the next one is in the future', () => {
  const firstSeen = local(1, 9);
  const now = local(14, 12);
  const missed = dueState(daily, { now, firstSeen, scheduledFrom: local(10, 9, 0) });
  assert.deepEqual(missed, { dueAt: local(11, 9), due: true, missedCount: 3 });
  const after = dueState(daily, { now, firstSeen, scheduledFrom: now });
  assert.deepEqual(after, { dueAt: local(15, 9), due: false, missedCount: 0 });
});

test('exactly one missed occurrence is due (not put off to the following one)', () => {
  const firstSeen = local(1, 9);
  const s = dueState(daily, { now: local(14, 10), firstSeen, scheduledFrom: local(13, 9) });
  assert.deepEqual(s, { dueAt: local(14, 9), due: true, missedCount: 0 });
  const at = dueState({ at: { time: '06:00' } }, { now: local(14, 7), firstSeen, scheduledFrom: local(13, 6) });
  assert.deepEqual(at, { dueAt: local(14, 6), due: true, missedCount: 0 });
});

test('dueState refuses a cadence it cannot work out, also for a never-run interval job', () => {
  assert.throws(() => dueState({ every: { interval: 'P1M' } }, { now: 1, firstSeen: 1 }), /unsupported interval/);
  assert.throws(() => dueState({}, { now: 1, firstSeen: 1 }), /at, every or rule/);
});
