'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the resolveTaskId fallback in brain-dump-existing-work.js:
//   1. Exact match still works (regression).
//   2. Unique prefix resolves correctly.
//   3. Protected case: truncated ID prefix matches two tasks (one archived) -> returns null (not dismissed).
//   4. Title match with ambiguity -> returns null.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { findExistingWorkForEntry, resolveTaskId } = require('../src/brain-dump-existing-work.js');

const ENTRY = {
  id: 'bd-1792293449127-non-assignable',
  serial: 1903,
  status: 'captured',
  rawText: 'x',
  capturedAt: '2026-10-18T03:17:29.000Z',
};

function pipeline() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bd-resolve-'));
}

function writeTask(pd, rel, task) {
  const dir = path.join(pd, 'queue', rel);
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, `${task.id}.json`);
  fs.writeFileSync(fp, JSON.stringify(task));
  return fp;
}

test('resolveTaskId: exact match returns reason "exact"', () => {
  const pd = pipeline();
  writeTask(pd, 'done', { id: 'adhoc-done-one', promptContext: { raisedFrom: 'brain-dump-1903' } });
  const r = resolveTaskId([pd], ENTRY);
  assert.equal(r.reason, 'exact');
  assert.equal(r.task.id, 'adhoc-done-one');
  assert.equal(r.state, 'done');
});

test('resolveTaskId: unique prefix resolves correctly', () => {
  // Create an entry whose brainDumpEntryId is long enough to extract a unique 15-char prefix.
  const uniqueId = 'bd-1792293449127-unique-prefix-resolve';
  const entry = { ...ENTRY, id: 'bd-1792293449127', brainDumpEntryId: uniqueId, title: undefined };

  const pd = pipeline();
  // Task whose ID starts with the first 15 chars of the entry's brainDumpEntryId.
  // First 15 chars of 'bd-1792293449127-unique-prefix-resolve' = 'bd-1792293449127'
  writeTask(pd, 'pending', { id: 'bd-1792293449127-some-note', promptContext: {} });
  const r = resolveTaskId([pd], entry);
  assert.equal(r.reason, 'prefix-unique');
  assert.equal(r.task.id, 'bd-1792293449127-some-note');
});

test('resolveTaskId: protected case - truncated prefix matches two tasks (one archived) -> returns null', () => {
  // Simulate the real-world hazard: a brain-dump entry with a truncated ID whose prefix
  // coincidentally matches two different tasks (one in pending, one in done/_archived).
  // The resolver MUST NOT pick one -- it must return null.
  const truncatedId = 'bd-1795862510316-truncated-task-id-resolution-in-intervie';
  const entry = { ...ENTRY, id: 'bd-1795862510316', brainDumpEntryId: truncatedId, title: undefined };

  const pd = pipeline();
  // First 15 chars of truncatedId = 'bd-1795862510316'
  // Task 1: in pending
  writeTask(pd, 'pending', { id: 'bd-1795862510316-task-a', promptContext: {} });
  // Task 2: in archived (different task, same prefix)
  writeTask(pd, path.join('done', '_archived', '2026-10'), { id: 'bd-1795862510316-task-b', promptContext: {} });

  const r = resolveTaskId([pd], entry);
  assert.equal(r, null, 'ambiguous prefix must not resolve to either task');
});

test('resolveTaskId: title match with ambiguity -> returns null', () => {
  const entry = { ...ENTRY, id: 'bd-1792293449127', title: 'Duplicate Title Here' };

  const pd = pipeline();
  writeTask(pd, 'pending', { id: 'task-one', title: 'Duplicate Title Here' });
  writeTask(pd, 'done', { id: 'task-two', title: 'Duplicate Title Here' });

  const r = resolveTaskId([pd], entry);
  assert.equal(r, null, 'ambiguous title must not resolve to either task');
});

test('resolveTaskId: no match across any rule -> returns null', () => {
  const entry = { ...ENTRY, id: 'bd-1792293449127', title: 'Nonexistent Title', brainDumpEntryId: 'bd-no-match-here' };

  const pd = pipeline();
  writeTask(pd, 'pending', { id: 'task-one', promptContext: {}, title: 'Other Title' });

  const r = resolveTaskId([pd], entry);
  assert.equal(r, null);
});

test('findExistingWorkForEntry: falls back to resolveTaskId on exact mismatch', () => {
  // Setup: an entry whose brainDumpEntryId is truncated and matches a task by prefix,
  // but no exact match exists.
  const truncatedId = 'bd-1795862510316-truncated-task-id-resolution-in-intervie';
  const entry = { ...ENTRY, id: 'bd-1795862510316', brainDumpEntryId: truncatedId };

  const pd = pipeline();
  writeTask(pd, 'pending', { id: 'bd-1795862510316-fallback', promptContext: {} });

  const r = findExistingWorkForEntry([pd], entry);
  assert.ok(r, 'should find a match via prefix fallback');
  assert.equal(r.taskId, 'bd-1795862510316-fallback');
  assert.equal(r.how, 'prefix-unique');
});

test('findExistingWorkForEntry: still returns null when no exact or fallback match', () => {
  const entry = { ...ENTRY, id: 'bd-1792293449127', brainDumpEntryId: 'bd-nope-nope-nope', title: 'No Match Title' };

  const pd = pipeline();
  writeTask(pd, 'pending', { id: 'task-one', promptContext: {}, title: 'Other Title' });

  const r = findExistingWorkForEntry([pd], entry);
  assert.equal(r, null);
});
