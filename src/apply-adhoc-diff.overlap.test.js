'use strict';

// HUB0567: queueSubTasks warns when a new piece's (file, route) matches an open hub piece. End-to-end against a temp pipeline dir; no model, no live state.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { queueSubTasks } = require('./apply-adhoc-diff.js');

function tempPipeline() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'overlap-test-'));
}

test('queueing B with the same file and route as open hub piece A warns naming A hub', () => {
  const dir = tempPipeline();
  try {
    const hubPieces = queueSubTasks([
      { title: 'Shared step', rawText: 'Edit the shared module.\nFiles: src/shared.js' },
      { title: 'Other step', rawText: 'Edit another module.\nFiles: src/other.js', after: 0 },
    ], dir, 'parent-a', { id: 'parent-a' });
    const hubId = hubPieces.hubLabel;
    assert.ok(hubId, 'task A must be queued as a hub');
    fs.mkdirSync(path.join(dir, 'queue', 'coordinating'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'queue', 'coordinating', `${hubId}.json`),
      JSON.stringify({ id: hubId, subTasks: hubPieces.map((t) => ({ id: t.id, title: t.title, status: 'pending' })) }, null, 2),
    );
    const b = queueSubTasks([{ title: 'Second task', rawText: 'Edit the shared module again.\nFiles: src/shared.js' }], dir, 'parent-b', { id: 'parent-b' });
    assert.ok(b.warnings.some((w) => w.includes(hubId)), `expected a warning naming ${hubId}, got ${JSON.stringify(b.warnings)}`);
    assert.ok(b.warnings.some((w) => /^overlaps HUB\d{4} piece \d{2}$/.test(w)), `expected overlap line format, got ${JSON.stringify(b.warnings)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no queue/coordinating directory: the write succeeds with no overlap warning and no throw', () => {
  const dir = tempPipeline();
  try {
    const r = queueSubTasks([{ title: 'Lone task', rawText: 'Edit it.\nFiles: src/lone.js' }], dir, 'parent-c', { id: 'parent-c' });
    assert.equal(r.length, 1);
    assert.deepEqual(r.warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
