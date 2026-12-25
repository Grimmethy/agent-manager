'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { append, finalEvents, LOG_PATH } = require('../../src/agent-manager/stage-events.js');

let createdByTest = false;

before(() => {
  if (fs.existsSync(LOG_PATH)) {
    throw new Error(`refusing to run: ${LOG_PATH} already exists and must not be touched`);
  }
});

after(() => {
  if (createdByTest && fs.existsSync(LOG_PATH)) fs.unlinkSync(LOG_PATH);
});

function markCreated() {
  createdByTest = true;
}

test('append writes one line per call and never rewrites earlier bytes', () => {
  append({ taskId: 'T-AO-1', stage: 'draft', phase: 'start', workerId: 'w1', seq: 1 });
  markCreated();
  append({ taskId: 'T-AO-1', stage: 'draft', phase: 'final', workerId: 'w1', seq: 2 });
  const before = fs.readFileSync(LOG_PATH);
  const linesBefore = before.toString('utf8').split('\n').filter(Boolean).length;

  append({ taskId: 'T-AO-1', stage: 'review', phase: 'start', workerId: 'w2', seq: 3 });
  const after = fs.readFileSync(LOG_PATH);
  const linesAfter = after.toString('utf8').split('\n').filter(Boolean).length;

  assert.ok(after.subarray(0, before.length).equals(before), 'earlier bytes changed');
  assert.equal(linesAfter, linesBefore + 1);
});

test('finalEvents returns only final events for the requested stage', () => {
  append({ taskId: 'T-STAGE', stage: 'review', phase: 'final', workerId: 'w1', seq: 1 });
  append({ taskId: 'T-STAGE', stage: 'apply', phase: 'final', workerId: 'w1', seq: 2 });
  const review = finalEvents('T-STAGE', 'review');
  assert.equal(review.length, 1);
  assert.equal(review[0].stage, 'review');
  assert.equal(review[0].phase, 'final');
});

test('finalEvents sorts by seq ascending', () => {
  append({ taskId: 'T-SEQ', stage: 'apply', phase: 'final', workerId: 'w1', seq: 3 });
  append({ taskId: 'T-SEQ', stage: 'apply', phase: 'final', workerId: 'w1', seq: 1 });
  append({ taskId: 'T-SEQ', stage: 'apply', phase: 'final', workerId: 'w1', seq: 2 });
  const seqs = finalEvents('T-SEQ', 'apply').map((e) => e.seq);
  assert.deepEqual(seqs, [1, 2, 3]);
});

test('crashed reviewer: a start with no final is excluded', () => {
  append({ taskId: 'T-CRASH', stage: 'review', phase: 'start', workerId: 'w9', seq: 1 });
  assert.deepEqual(finalEvents('T-CRASH', 'review'), []);
});

test('finalEvents excludes other tasks', () => {
  append({ taskId: 'T-OTHER', stage: 'review', phase: 'final', workerId: 'w1', seq: 1 });
  assert.deepEqual(finalEvents('T-MISSING', 'review'), []);
  assert.equal(finalEvents('T-OTHER', 'review').length, 1);
});

test('append rejects an invalid stage or phase', () => {
  assert.throws(() => append({ taskId: 'T-BAD', stage: 'deploy', phase: 'start', seq: 1 }), TypeError);
  assert.throws(() => append({ taskId: 'T-BAD', stage: 'draft', phase: 'begin', seq: 1 }), TypeError);
});
