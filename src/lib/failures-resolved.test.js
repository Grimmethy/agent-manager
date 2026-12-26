'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readMarks, writeMark } = require('./failures-resolved');
const { CATEGORIES } = require('./failure-reader');

const tmpMarks = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'failures-marks-')), 'marks.json');
const CAUSE_A = CATEGORIES[0][0];
const CAUSE_B = CATEGORIES[1][0];

test('a missing marks file reads as no marks', () => {
  assert.deepEqual(readMarks(tmpMarks()), {});
});

test('an unknown cause throws and writes nothing', () => {
  const p = tmpMarks();
  assert.throws(() => writeMark(p, 'not-a-real-cause', { note: 'x' }), /unknown failure cause/);
  assert.equal(fs.existsSync(p), false);
});

test('write then read round-trips the mark', () => {
  const p = tmpMarks();
  writeMark(p, CAUSE_A, { note: 'fixed in prompt', fixTaskId: 'HUB0042' });
  const marks = readMarks(p);
  assert.equal(marks[CAUSE_A].note, 'fixed in prompt');
  assert.equal(marks[CAUSE_A].fixTaskId, 'HUB0042');
  assert.match(marks[CAUSE_A].resolvedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('a second write changes only its own cause', () => {
  const p = tmpMarks();
  writeMark(p, CAUSE_A, { note: 'a' });
  writeMark(p, CAUSE_B, { note: 'b' });
  const marks = readMarks(p);
  assert.equal(marks[CAUSE_A].note, 'a');
  assert.equal(marks[CAUSE_B].note, 'b');
});

test('an empty fixTaskId is left out of the mark', () => {
  const p = tmpMarks();
  writeMark(p, CAUSE_A, { note: '', fixTaskId: '   ' });
  assert.equal('fixTaskId' in readMarks(p)[CAUSE_A], false);
});
