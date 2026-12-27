'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// FF-4/4a: review-runner.sh routes every queue-folder move and record write through
// src/queue-owner.js. These tests exercise that owner against temp pipeline folders and
// statically pin that the script no longer makes direct queue writes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const queueOwner = require('../src/queue-owner.js');

function mkPipeline() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-runner-test-'));
  for (const s of ['review', 'approved', 'blocked']) {
    fs.mkdirSync(path.join(root, 'queue', s), { recursive: true });
  }
  return root;
}

function writeRecord(pipelineDir, state, taskId, data) {
  const file = path.join(pipelineDir, 'queue', state, `${taskId}.json`);
  fs.writeFileSync(file, JSON.stringify({ taskId, ...data }, null, 2));
  return file;
}

function readRecord(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('move: approved record leaves review/ and lands in approved/', () => {
  const pipelineDir = mkPipeline();
  writeRecord(pipelineDir, 'review', 'T1', { title: 'one' });

  const res = queueOwner.move('T1', 'approved', { pipelineDir });

  assert.equal(res.moved, true);
  assert.equal(res.from, 'review');
  assert.equal(res.to, 'approved');
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'review', 'T1.json')), false);
  assert.equal(readRecord(path.join(pipelineDir, 'queue', 'approved', 'T1.json')).title, 'one');
});

test('move: blocked record lands in blocked/ and is not clobbered', () => {
  const pipelineDir = mkPipeline();
  writeRecord(pipelineDir, 'review', 'T2', { title: 'two' });

  const res = queueOwner.move('T2', 'blocked', { pipelineDir });

  assert.equal(res.moved, true);
  assert.equal(readRecord(path.join(pipelineDir, 'queue', 'blocked', 'T2.json')).title, 'two');
});

test('move: clash with a different record quarantines the incoming one and keeps the existing dest', () => {
  const pipelineDir = mkPipeline();
  writeRecord(pipelineDir, 'review', 'T3', { title: 'incoming' });
  const destFile = writeRecord(pipelineDir, 'blocked', 'T3', { title: 'existing', taskId: 'OTHER' });

  const res = queueOwner.move('T3', 'blocked', { pipelineDir });

  assert.equal(res.moved, false);
  assert.equal(res.reason, 'clash');
  // Incoming record is copied to queue/clash/; the source is left in review/ (never deleted on a clash).
  assert.ok(res.quarantine && res.quarantine.startsWith(path.join(pipelineDir, 'queue', 'clash')));
  assert.equal(readRecord(res.quarantine).title, 'incoming');
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'review', 'T3.json')), true);
  // Existing destination is not overwritten; a clash history line is appended to it.
  const dest = readRecord(destFile);
  assert.equal(dest.title, 'existing');
  assert.equal(dest.history[dest.history.length - 1].type, 'clash');
});

test('move: a record already in the target state is left alone', () => {
  const pipelineDir = mkPipeline();
  writeRecord(pipelineDir, 'blocked', 'T4', { title: 'four' });

  const res = queueOwner.move('T4', 'blocked', { pipelineDir });

  assert.deepEqual(res, { moved: false, reason: 'already-there' });
});

test('update: patches reviewFailureCount in place and is atomic (no tmp leftovers)', () => {
  const pipelineDir = mkPipeline();
  const file = writeRecord(pipelineDir, 'review', 'T5', { reviewFailureCount: 1 });

  const res = queueOwner.update('T5', { reviewFailureCount: 2 }, { pipelineDir });

  assert.equal(res.updated, true);
  assert.equal(readRecord(file).reviewFailureCount, 2);
  const leftovers = fs.readdirSync(path.join(pipelineDir, 'queue', 'review')).filter((n) => n.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('update: a missing record reports gone instead of creating one', () => {
  const pipelineDir = mkPipeline();

  const res = queueOwner.update('NOPE', { reviewFailureCount: 1 }, { pipelineDir });

  assert.deepEqual(res, { updated: false, reason: 'gone' });
});

test('review-runner.sh makes no direct queue mv or writeFileSync (code lines only)', () => {
  const script = path.join(__dirname, '..', 'scripts', 'review-runner.sh');
  const code = fs
    .readFileSync(script, 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'));
  const joined = code.join('\n');
  assert.equal(/\bmv\s+-n\b/.test(joined), false, 'direct mv -n found');
  assert.equal(/writeFileSync/.test(joined), false, 'direct fs.writeFileSync found');
  assert.equal(/review-move\.js/.test(joined), false, 'review-move.js still called');
  assert.match(joined, /queue-owner\.js/);
});
