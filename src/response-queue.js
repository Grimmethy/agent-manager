'use strict';

// response-queue.js -- which waiting item is handled next. Pure: no fs, no timers, no spawns, no interrupts.
// The rule lives in response-queue.rules.json beside this file; pass a different rules object to change the order.

const DEFAULT_RULES = require('./response-queue.rules.json');

function toMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

// items: [{ kind, waitingSince, ...rest }] -> the same items in handling order, each with position (1-based),
// kind and waitingSince, plus reason when it needs one ('no-waiting-since' or 'unknown-kind').
function order(items, rules = DEFAULT_RULES) {
  if (!Array.isArray(items)) throw new TypeError('order: items must be an array');
  const kinds = (rules && rules.kinds) || {};
  const ranked = [];
  const unstamped = [];
  items.forEach((item, index) => {
    const kind = item && item.kind;
    const known = Object.prototype.hasOwnProperty.call(kinds, kind);
    const priority = known ? kinds[kind] : Infinity;
    const ms = toMs(item && item.waitingSince);
    if (ms === null) unstamped.push({ item, index });
    else ranked.push({ item, index, ms, priority, known });
  });
  ranked.sort((a, b) => (a.priority - b.priority) || (a.ms - b.ms) || (a.index - b.index));

  const out = [];
  for (const r of ranked) {
    const entry = { ...r.item, kind: r.item.kind, waitingSince: r.item.waitingSince, position: out.length + 1 };
    if (!r.known) entry.reason = 'unknown-kind';
    out.push(entry);
  }
  for (const u of unstamped) {
    out.push({ ...u.item, kind: u.item.kind, waitingSince: null, position: out.length + 1, reason: u.item.reason || 'no-waiting-since' });
  }
  return out;
}

module.exports = { order, DEFAULT_RULES };
