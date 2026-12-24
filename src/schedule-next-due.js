'use strict';

// Next-due calculator for the schedule registry (schedule.json). Pure: no I/O, no timers, no clock reads; every instant comes from the arguments.
//
// Cadences are the registry's own shapes (src/schedule-schema.js):
//   { at:    { time: 'HH:MM', weekday?: 1-7 (1 = Monday) or 'mon'..'sun' } }   wall-clock time in the system's local zone
//   { every: { interval: ISO 8601 duration } }                                weeks, days, hours, minutes, seconds; occurrences are anchor + k * interval
//   { rule:  { name } }                                                       rules[name]({ now, lastDue }) returns the next occurrence after `now`
//
// The scheduler asks dueState(): when is this entry due, given when it was first seen and the instant it was last started (or skipped)? An entry that
// missed several occurrences while nothing ran is due ONCE: starting it moves `scheduledFrom` to now, and the next due time is after now.

// Stops the count of missed occurrences for a very old `scheduledFrom`; only the reported number is affected, never when a job runs.
const MAX_MISSED_SCAN = 10000;

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DURATION_RE = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
const UNIT_MS = [7 * 86400000, 86400000, 3600000, 60000, 1000];

// Milliseconds in an ISO 8601 duration of fixed length. Months and years are not a fixed length and are refused, as is a zero duration.
function intervalMs(text) {
  const m = DURATION_RE.exec(String(text));
  const total = m ? UNIT_MS.reduce((sum, unit, i) => sum + Number(m[i + 1] || 0) * unit, 0) : 0;
  if (!(total > 0)) throw new Error(`unsupported interval "${text}": use weeks, days, hours, minutes or seconds, for example P1D or PT15M`);
  return total;
}

// Registry weekday -> Date#getDay() (0 = Sunday).
function weekdayIndex(weekday) {
  if (weekday === undefined) return undefined;
  const iso = typeof weekday === 'number' ? weekday : WEEKDAYS.indexOf(String(weekday).toLowerCase()) + 1;
  if (!Number.isInteger(iso) || iso < 1 || iso > 7) throw new Error(`invalid weekday "${weekday}"`);
  return iso % 7;
}

// First 'at' occurrence strictly after afterMs, in local wall-clock time (DST gaps and overlaps follow Date).
function nextAt(at, afterMs) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(at.time));
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`invalid time "${at.time}", expected HH:MM`);
  const day = weekdayIndex(at.weekday);
  const base = new Date(afterMs);
  for (let i = 0; i <= 14; i++) {
    const c = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, Number(m[1]), Number(m[2]), 0, 0);
    if (day !== undefined && c.getDay() !== day) continue;
    if (c.getTime() > afterMs) return c.getTime();
  }
  throw new Error(`no occurrence found for time ${at.time}`);
}

// The first occurrence strictly after `after`. `anchor` is where an 'every' cadence counts from.
function nextAfter(cadence, after, { anchor = after, rules = {} } = {}) {
  if (!Number.isFinite(after)) throw new TypeError('nextAfter: "after" must be epoch milliseconds');
  let next;
  if (cadence && cadence.at) {
    next = nextAt(cadence.at, after);
  } else if (cadence && cadence.every) {
    const step = intervalMs(cadence.every.interval);
    next = anchor + (Math.floor((after - anchor) / step) + 1) * step;
  } else if (cadence && cadence.rule) {
    const name = cadence.rule.name;
    const fn = Object.prototype.hasOwnProperty.call(rules, name) ? rules[name] : undefined;
    if (typeof fn !== 'function') throw new Error(`unknown rule "${name}"`);
    next = Number(fn({ now: after, lastDue: after }));
  } else {
    throw new Error('cadence must have at, every or rule');
  }
  if (!(next > after)) throw new Error('the next occurrence is not later than the time it was asked from');
  return next;
}

// { dueAt, due, missedCount } for one entry. firstSeen: when the scheduler first saw it. scheduledFrom: when it was last started or skipped, or null.
// Never run: an interval job is due at once (firstSeen); a clock or rule job waits for its first occurrence after firstSeen.
// missedCount: occurrences after dueAt that have already passed too (they are NOT run again).
function dueState(cadence, { now, firstSeen, scheduledFrom = null, rules = {} }) {
  const opts = { anchor: firstSeen, rules };
  let dueAt;
  if (scheduledFrom !== null) dueAt = nextAfter(cadence, scheduledFrom, opts);
  else if (cadence && cadence.every) dueAt = firstSeen;
  else dueAt = nextAfter(cadence, firstSeen, opts);
  if (dueAt > now) return { dueAt, due: false, missedCount: 0 };
  let missedCount = 0;
  for (let t = nextAfter(cadence, dueAt, opts); t <= now && missedCount < MAX_MISSED_SCAN; t = nextAfter(cadence, t, opts)) missedCount++;
  return { dueAt, due: true, missedCount };
}

module.exports = { intervalMs, nextAfter, dueState };
