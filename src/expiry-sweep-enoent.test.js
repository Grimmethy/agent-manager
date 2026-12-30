'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the ENOENT branch of expiry-sweep.js: a task a worker claims between findExpired and the staging rename must be dismissed,
// counted in summary.claimedMidSweep and summary.dismissed, and never archived or approved by the sweep. The control case (no race) must still archive.
//
// Run: node --test src/expiry-sweep-enoent.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sweepExpiry } = require('./expiry-sweep.js');

function setup() {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'expiry-sweep-enoent-'));
  for (const d of ['pending', 'approved', path.join('done', '_archived_no_action')]) fs.mkdirSync(path.join(pipelineDir, 'queue', d), { recursive: true });
  return pipelineDir;
}
const at = (pipelineDir, dir, id) => path.join(pipelineDir, 'queue', dir, `${id}.json`);

function put(pipelineDir, id, extra = {}) {
  const task = { id, source: 'fake_source', history: [], old: true, ...extra };
  fs.writeFileSync(at(pipelineDir, 'pending', id), JSON.stringify(task, null, 2));
  return task;
}

// Fake source. When `claimIds` is given, findExpired deletes those pending files first -- simulating a worker claiming them
// between the sweep's read and its staging rename (the rename then fails with ENOENT).
function fakeSource(pipelineDir, { claimIds = [] } = {}) {
  return {
    name: 'fake_source',
    expiry: {
      idPrefixes: ['fake-'],
      findExpired: ({ tasks }) => {
        for (const id of claimIds) fs.unlinkSync(at(pipelineDir, 'pending', id));
        return tasks.filter((t) => t.task.old).map((t) => ({ id: t.id, action: 'archive', reason: 'too old' }));
      },
    },
  };
}

test('claim race: a task claimed mid-sweep is dismissed, not archived or approved', () => {
  const dir = setup();
  put(dir, 'fake-raced');
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  let summary;
  try {
    summary = sweepExpiry({ pipelineDir: dir, sources: [fakeSource(dir, { claimIds: ['fake-raced'] })], force: true });
  } finally {
    console.warn = origWarn;
  }
  assert.equal(fs.existsSync(at(dir, 'pending', 'fake-raced')), false);
  assert.equal(fs.existsSync(at(dir, 'done/_archived_no_action', 'fake-raced')), false, 'must not be archived by the sweep');
  assert.equal(fs.existsSync(at(dir, 'approved', 'fake-raced')), false, 'must not be approved by the sweep');
  assert.equal(summary.claimedMidSweep, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.archived, 0);
  assert.equal(summary.errors, 0);
  assert.ok(summary.dismissed.some((d) => d.id === 'fake-raced' && d.reason === 'claimed-by-worker-mid-sweep'));
  assert.ok(warnings.some((w) => w.includes('fake-raced') && w.includes('claimed by a worker mid-sweep')));
});

test('control: an un-raced expired task is archived with claimedMidSweep 0', () => {
  const dir = setup();
  put(dir, 'fake-old');
  const summary = sweepExpiry({ pipelineDir: dir, sources: [fakeSource(dir)], force: true });
  assert.equal(summary.archived, 1);
  assert.equal(summary.claimedMidSweep, 0);
  assert.equal(summary.dismissed.length, 0);
  assert.equal(fs.existsSync(at(dir, 'pending', 'fake-old')), false);
  assert.equal(fs.existsSync(at(dir, 'done/_archived_no_action', 'fake-old')), true);
});
