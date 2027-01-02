'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// HUB0843 2/3: loadBrainDump throws BrainDumpQueueCorruptError on invalid JSON or a wrong
// top-level shape, skips malformed items, and keeps the missing-file empty state.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadBrainDump } = require('../src/apply-group-a-brain-dump.js');
const { BrainDumpQueueCorruptError } = require('../src/brain-dump-queue-validate.js');

function tmpFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-load-'));
  const file = path.join(dir, 'brain-dump.json');
  if (contents !== undefined) fs.writeFileSync(file, contents);
  return file;
}

const validItem = (id) => ({ id, capturedAt: '2027-01-01T00:00:00.000Z', rawText: `note ${id}`, status: 'captured' });

test('loadBrainDump throws BrainDumpQueueCorruptError on invalid JSON', () => {
  const file = tmpFile('{not json');
  assert.throws(() => loadBrainDump(file), BrainDumpQueueCorruptError);
});

test('loadBrainDump throws BrainDumpQueueCorruptError on a wrong top-level shape', () => {
  assert.throws(() => loadBrainDump(tmpFile('[]')), BrainDumpQueueCorruptError);
  assert.throws(() => loadBrainDump(tmpFile('{"entries":"nope"}')), BrainDumpQueueCorruptError);
});

test('loadBrainDump returns only valid items and counts one malformed item as skipped', () => {
  const file = tmpFile(JSON.stringify({ entries: [validItem('a'), { id: 42 }, validItem('b')] }));
  const result = loadBrainDump(file);
  assert.deepEqual(result.items.map((e) => e.id), ['a', 'b']);
  assert.equal(result.skipped, 1);
});

test('loadBrainDump returns an empty queue without throwing when the file is missing', () => {
  const file = tmpFile();
  assert.deepEqual(loadBrainDump(file), { items: [], skipped: 0 });
});
