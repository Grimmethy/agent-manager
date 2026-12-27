'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pickClaimableTasks } = require('../src/next-claimable-task.js');

// Builds <tmp>/queue/pending with one JSON file per task, returns the pending dir.
function makePending(tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hold-test-'));
  const pending = path.join(root, 'queue', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  for (const t of tasks) {
    fs.writeFileSync(path.join(pending, `${t.id}.json`), JSON.stringify(t));
  }
  return pending;
}

const base = (id, extra = {}) => ({ id, title: id, source: 'manual', ...extra });

test('a task whose own hold is active is skipped and its id is reported in skippedHeld', () => {
  const pending = makePending([base('t-held', { hold: { active: true, id: 't-held' } })]);
  const res = pickClaimableTasks(pending, 'lane-test', { withScopeSkipCount: true, criticalState: [] });
  assert.ok(!res.items.includes('t-held.json'));
  assert.deepEqual(res.skippedHeld, ['t-held']);
});

test('a task with an active hold naming a different id is still returned (protected case)', () => {
  const pending = makePending([base('t-stale', { hold: { active: true, id: 'other-id' } })]);
  const res = pickClaimableTasks(pending, 'lane-test', { withScopeSkipCount: true, criticalState: [] });
  assert.ok(res.items.includes('t-stale.json'));
  assert.deepEqual(res.skippedHeld, []);
});

test('a task whose hold is released (active false) is still returned', () => {
  const pending = makePending([base('t-released', { hold: { active: false, id: 't-released' } })]);
  const res = pickClaimableTasks(pending, 'lane-test', { withScopeSkipCount: true, criticalState: [] });
  assert.ok(res.items.includes('t-released.json'));
  assert.deepEqual(res.skippedHeld, []);
});

test('a task with hold: null is still returned', () => {
  const pending = makePending([base('t-null', { hold: null })]);
  const res = pickClaimableTasks(pending, 'lane-test', { withScopeSkipCount: true, criticalState: [] });
  assert.ok(res.items.includes('t-null.json'));
  assert.deepEqual(res.skippedHeld, []);
});

test('bare-array form is unchanged and still excludes held tasks', () => {
  const pending = makePending([
    base('t-held', { hold: { active: true, id: 't-held' } }),
    base('t-free'),
  ]);
  const items = pickClaimableTasks(pending, 'lane-test', { criticalState: [] });
  assert.ok(Array.isArray(items));
  assert.ok(!items.includes('t-held.json'));
  assert.ok(items.includes('t-free.json'));
});
