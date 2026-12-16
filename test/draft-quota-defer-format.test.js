'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeferred, deferredCheck, deferUntilMs } = require('../src/draft-quota.js');

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const FUTURE_MS = NOW + 60 * 60 * 1000;
const PAST_MS = NOW - 60 * 60 * 1000;

test('ms-epoch number in the future is deferred', () => {
  assert.equal(isDeferred({ deferUntil: FUTURE_MS }, NOW), true);
});

test('ms-epoch number in the past is not deferred', () => {
  assert.equal(isDeferred({ deferUntil: PAST_MS }, NOW), false);
});

test('all-digit ms-epoch string in the future is deferred', () => {
  assert.equal(isDeferred({ deferUntil: String(FUTURE_MS) }, NOW), true);
});

test('legacy ISO string in the future is deferred', () => {
  assert.equal(isDeferred({ deferUntil: new Date(FUTURE_MS).toISOString() }, NOW), true);
});

test('legacy ISO string in the past is not deferred', () => {
  assert.equal(isDeferred({ deferUntil: new Date(PAST_MS).toISOString() }, NOW), false);
});

test('deferUntilMs normalizes both formats to the same ms', () => {
  const iso = new Date(FUTURE_MS).toISOString();
  assert.equal(deferUntilMs({ deferUntil: FUTURE_MS }), FUTURE_MS);
  assert.equal(deferUntilMs({ deferUntil: iso }), FUTURE_MS);
});

test('malformed deferUntil is not deferred and writes a history event', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'defer-format-'));
  const taskPath = path.join(dir, 'task.json');
  fs.writeFileSync(taskPath, JSON.stringify({ id: 'T1', deferUntil: 'not-a-date', history: [] }));
  try {
    assert.equal(deferredCheck(taskPath, NOW), false);
    const after = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
    const ev = after.history.find((h) => h.stage === 'deferred-unparseable');
    assert.ok(ev, 'expected a deferred-unparseable history event');
    assert.match(ev.detail, /not-a-date/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
