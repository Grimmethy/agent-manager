'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// review-test-coverage-counter.test.js -- four tests for recordTestGate:
//   1. Three calls on one day accumulate evaluated/wouldReject/rejected correctly.
//   2. Two calls with different now dates produce two keys each with evaluated=1.
//   3. An unwritable path (nonexistent dir) returns without throwing and leaves
//      any prior file unchanged.
//   4. The file is valid JSON after each call.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { recordTestGate } = require('./review-test-coverage-counter.js');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rtgc-'));
}

test('three calls on one day accumulate evaluated/wouldReject/rejected', () => {
  const dir = makeTmpDir();
  const countsPath = path.join(dir, 'counts.json');
  try {
    const now = new Date('2026-01-15T10:00:00Z');
    recordTestGate({ mode: 'enforce', wouldReject: false, rejected: false, file: 'a.js' }, { countsPath, now });
    recordTestGate({ mode: 'enforce', wouldReject: true, rejected: true, file: 'b.js' }, { countsPath, now });
    recordTestGate({ mode: 'report', wouldReject: false, rejected: false, file: 'c.js' }, { countsPath, now });
    const data = JSON.parse(fs.readFileSync(countsPath, 'utf8'));
    assert.equal(Object.keys(data).length, 1);
    assert.equal(data['2026-01-15'].evaluated, 3);
    assert.equal(data['2026-01-15'].wouldReject, 1);
    assert.equal(data['2026-01-15'].rejected, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two calls with different now dates produce two keys each with evaluated=1', () => {
  const dir = makeTmpDir();
  const countsPath = path.join(dir, 'counts.json');
  try {
    const now1 = new Date('2026-03-01T10:00:00Z');
    const now2 = new Date('2026-03-02T10:00:00Z');
    recordTestGate({ mode: 'enforce', wouldReject: false, rejected: false, file: 'a.js' }, { countsPath, now: now1 });
    recordTestGate({ mode: 'report', wouldReject: false, rejected: false, file: 'b.js' }, { countsPath, now: now2 });
    const data = JSON.parse(fs.readFileSync(countsPath, 'utf8'));
    assert.equal(Object.keys(data).length, 2);
    assert.equal(data['2026-03-01'].evaluated, 1);
    assert.equal(data['2026-03-02'].evaluated, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unwritable path returns without throwing and leaves prior file unchanged', () => {
  const dir = makeTmpDir();
  const goodPath = path.join(dir, 'good.json');
  const badPath = path.join(dir, 'no-such-subdir', 'counts.json');
  try {
    // First, write a real value to the good path.
    recordTestGate({ mode: 'enforce', wouldReject: false, rejected: false, file: 'a.js' }, { countsPath: goodPath, now: new Date('2026-01-01T00:00:00Z') });
    const priorContent = fs.readFileSync(goodPath, 'utf8');
    const priorStat = fs.statSync(goodPath);

    // Now try to write to an unwritable path (nonexistent subdir).
    assert.doesNotThrow(() => {
      recordTestGate({ mode: 'enforce', wouldReject: false, rejected: false, file: 'b.js' }, { countsPath: badPath, now: new Date('2026-01-01T00:00:00Z') });
    });

    // The good file should be unchanged.
    const currentContent = fs.readFileSync(goodPath, 'utf8');
    const currentStat = fs.statSync(goodPath);
    assert.equal(currentContent, priorContent);
    assert.equal(currentStat.size, priorStat.size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file is valid JSON after each call', () => {
  const dir = makeTmpDir();
  const countsPath = path.join(dir, 'counts.json');
  try {
    const now = new Date('2026-05-10T12:00:00Z');
    recordTestGate({ mode: 'enforce', wouldReject: true, rejected: true, file: 'a.js' }, { countsPath, now });
    const data1 = JSON.parse(fs.readFileSync(countsPath, 'utf8'));
    assert.ok(data1['2026-05-10']);
    assert.equal(data1['2026-05-10'].evaluated, 1);
    assert.equal(data1['2026-05-10'].wouldReject, 1);
    assert.equal(data1['2026-05-10'].rejected, 1);

    recordTestGate({ mode: 'report', wouldReject: false, rejected: false, file: 'b.js' }, { countsPath, now });
    const data2 = JSON.parse(fs.readFileSync(countsPath, 'utf8'));
    assert.ok(data2['2026-05-10']);
    assert.equal(data2['2026-05-10'].evaluated, 2);
    assert.equal(data2['2026-05-10'].wouldReject, 1);
    assert.equal(data2['2026-05-10'].rejected, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
