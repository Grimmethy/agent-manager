'use strict';

// Pure check: is the fortnightly maintenance reminder due?
// No timers, no scheduling, no side effects. Callers decide when to evaluate it.

const FORTNIGHT_MS = 14 * 24 * 60 * 60 * 1000;

function toMs(value) {
  if (typeof value === 'number') return value;
  return Date.parse(value);
}

/**
 * Returns true when 14 or more days have passed since lastRunAt.
 * A missing (or unparseable) lastRunAt counts as due.
 * @param {string|number|null|undefined} lastRunAt ISO string or epoch milliseconds
 * @param {string|number} now ISO string or epoch milliseconds
 * @returns {boolean}
 */
function isReminderDue(lastRunAt, now) {
  if (lastRunAt === null || lastRunAt === undefined || lastRunAt === '') return true;
  const last = toMs(lastRunAt);
  const current = toMs(now);
  if (Number.isNaN(last)) return true;
  if (Number.isNaN(current)) return false;
  return current - last >= FORTNIGHT_MS;
}

module.exports = { isReminderDue };
