'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildTaskIndex, lookupEntryInIndex } = require('../src/brain-dump-reconcile-sweep.js');

function makePipeline(tasks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-serial-'));
  const done = path.join(dir, 'queue', 'done');
  fs.mkdirSync(done, { recursive: true });
  for (const t of tasks) fs.writeFileSync(path.join(done, `${t.id}.json`), JSON.stringify(t));
  return dir;
}

test('rule 2 serial match: raisedFrom brain-dump-<serial> matches entry.serial', () => {
  const dir = makePipeline([{ id: 'TASK-SERIAL-1', source: 'adhoc', raisedFrom: 'brain-dump-42' }]);
  try {
    const index = buildTaskIndex(dir);
    const hit = lookupEntryInIndex({ id: 'BD-ENTRY-XYZ', serial: 42 }, index);
    assert.deepEqual(hit, { taskId: 'TASK-SERIAL-1', how: 'raisedFrom' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rule 2 serial match: an entry with no matching task stays unmatched', () => {
  const dir = makePipeline([{ id: 'TASK-SERIAL-1', source: 'adhoc', raisedFrom: 'brain-dump-42' }]);
  try {
    const index = buildTaskIndex(dir);
    assert.equal(lookupEntryInIndex({ id: 'BD-ENTRY-XYZ', serial: 43 }, index), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rule 2 serial match: brain_dump_sort tasks are never matched', () => {
  const dir = makePipeline([{ id: 'TASK-SORT-1', source: 'brain_dump_sort', raisedFrom: 'brain-dump-7' }]);
  try {
    const index = buildTaskIndex(dir);
    assert.equal(lookupEntryInIndex({ id: 'BD-ENTRY-Y', serial: 7 }, index), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
