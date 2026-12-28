'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Keep HOME on a temp directory. This module does no model or network work.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'implement-checkpoint-home-'));

const { writeCheckpoint, readCheckpoint, archiveCheckpoint, checkDraftDiff, checkpointPath } = require('../src/implement-checkpoint.js');

function tempInstances() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'implement-instances-'));
}

test('write then read round-trips the checkpoint', () => {
  const dir = tempInstances();
  const res = writeCheckpoint(dir, 'HUB0001-01', { completedEdits: ['a.js'], diffText: 'diff --git', transcriptSummary: 'summary' });
  assert.deepEqual(res, { ok: true });
  const back = readCheckpoint(dir, 'HUB0001-01');
  assert.deepEqual(back.completedEdits, ['a.js']);
  assert.equal(back.diffText, 'diff --git');
  assert.equal(back.transcriptSummary, 'summary');
  assert.equal(back.taskId, 'HUB0001-01');
});

test('a missing checkpoint reads as null', () => {
  assert.equal(readCheckpoint(tempInstances(), 'nope'), null);
});

test('a corrupt checkpoint reads as null without throwing', () => {
  const dir = tempInstances();
  fs.mkdirSync(path.join(dir, 'checkpoints'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'checkpoints', 'bad.json'), '{not json');
  assert.doesNotThrow(() => readCheckpoint(dir, 'bad'));
  assert.equal(readCheckpoint(dir, 'bad'), null);
});

test('a write failure returns a failure result without throwing', () => {
  const dir = tempInstances();
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  let res;
  assert.doesNotThrow(() => { res = writeCheckpoint(blocker, 'HUB0002-01', { diffText: 'x' }); });
  assert.equal(res.ok, false);
  assert.equal(typeof res.error, 'string');
});

test('archiveCheckpoint moves the file into the archived folder', () => {
  const dir = tempInstances();
  writeCheckpoint(dir, 'HUB0003-01', { diffText: 'one' });
  const res = archiveCheckpoint(dir, 'HUB0003-01');
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(checkpointPath(dir, 'HUB0003-01')), false);
  assert.equal(fs.existsSync(path.join(dir, 'checkpoints', 'archived', 'HUB0003-01.json')), true);
});

test('a second archive with the same taskId does not overwrite the first', () => {
  const dir = tempInstances();
  writeCheckpoint(dir, 'HUB0004-01', { diffText: 'first' });
  archiveCheckpoint(dir, 'HUB0004-01');
  writeCheckpoint(dir, 'HUB0004-01', { diffText: 'second' });
  const res = archiveCheckpoint(dir, 'HUB0004-01');
  assert.equal(res.ok, true);
  const first = JSON.parse(fs.readFileSync(path.join(dir, 'checkpoints', 'archived', 'HUB0004-01.json'), 'utf8'));
  assert.equal(first.diffText, 'first');
});

test('checkDraftDiff returns submit, retry, or incomplete', () => {
  assert.equal(checkDraftDiff({ summary: 'done', diff: 'diff --git a b' }), 'submit');
  assert.equal(checkDraftDiff({ summary: '  ', diff: 'diff --git a b' }), 'retry');
  assert.equal(checkDraftDiff({ summary: 'done', diff: '   ' }), 'incomplete');
});
