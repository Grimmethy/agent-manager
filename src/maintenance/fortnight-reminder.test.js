'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isReminderDue } = require('./fortnight-reminder.js');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-10-08T06:00:00Z');

test('a run 15 days ago is due', () => {
  assert.equal(isReminderDue(NOW - 15 * DAY, NOW), true);
});

test('a run 3 days ago is not due', () => {
  assert.equal(isReminderDue(NOW - 3 * DAY, NOW), false);
});

test('no prior run is due', () => {
  assert.equal(isReminderDue(null, NOW), true);
  assert.equal(isReminderDue(undefined, NOW), true);
});

test('exactly 14 days ago is due', () => {
  assert.equal(isReminderDue(NOW - 14 * DAY, NOW), true);
});

test('accepts ISO string timestamps', () => {
  assert.equal(isReminderDue('2026-09-01T06:00:00Z', '2026-10-08T06:00:00Z'), true);
  assert.equal(isReminderDue('2026-10-05T06:00:00Z', '2026-10-08T06:00:00Z'), false);
});
