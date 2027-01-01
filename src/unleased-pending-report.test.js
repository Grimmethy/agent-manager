'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Run: node --test src/unleased-pending-report.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { listUnleasedOld, OLD_AFTER_MS } = require('./unleased-pending-report.js');

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const OLD = new Date(NOW - 25 * 60 * 60 * 1000);

// Temp pending dir: an old unleased file, an old leased file, a fresh unleased file, an old file that is not JSON.
function makePending() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unleased-report-'));
  const files = {
    'old-unleased.json': JSON.stringify({ id: 'a' }),
    'old-leased.json': JSON.stringify({ id: 'b', leasedTo: 'node-1' }),
    'fresh-unleased.json': JSON.stringify({ id: 'c' }),
    'old-broken.json': '{not json',
  };
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  for (const name of ['old-unleased.json', 'old-leased.json', 'old-broken.json']) {
    fs.utimesSync(path.join(dir, name), OLD, OLD);
  }
  return dir;
}

function captureLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    return { result: fn(), lines };
  } finally {
    console.log = original;
  }
}

// Writes one file with the given body and sets its mtime (ms since epoch) to mtimeMs.
function writeAt(dir, name, body, mtimeMs) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body);
  const t = new Date(mtimeMs);
  fs.utimesSync(p, t, t);
  return p;
}

// Runs fn with a fresh temp dir and removes it afterwards.
function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unleased-report-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('returns and logs only the old unleased file', () => {
  const dir = makePending();
  try {
    const { result, lines } = captureLog(() => listUnleasedOld(dir, NOW));
    const expected = path.join(dir, 'old-unleased.json');
    assert.deepEqual(result, [expected]);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(expected));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('leaves every file in the directory present and byte-identical', () => {
  const dir = makePending();
  try {
    const before = Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]));
    captureLog(() => listUnleasedOld(dir, NOW));
    const after = Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]));
    assert.deepEqual(after, before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Age boundary: guarded by the age check in listUnleasedOld (src/unleased-pending-report.js:24).
test('age boundary: a file exactly OLD_AFTER_MS old is included, one millisecond newer is excluded', () => {
  withTempDir((dir) => {
    const atBoundary = writeAt(dir, 'at-boundary.json', '{"id":"e"}', NOW - OLD_AFTER_MS);
    writeAt(dir, 'one-ms-newer.json', '{"id":"f"}', NOW - OLD_AFTER_MS + 1);
    const { result } = captureLog(() => listUnleasedOld(dir, NOW));
    assert.deepEqual(result, [atBoundary]);
  });
});

// leasedTo guard: listUnleasedOld (src/unleased-pending-report.js:29) treats a falsy leasedTo as unleased.
// Each case also holds an old file with a non-empty leasedTo, so removing the check makes that control show up.
test('leasedTo null: the record is treated as unleased and included', () => {
  withTempDir((dir) => {
    const target = writeAt(dir, 'null-leased.json', JSON.stringify({ id: 'g', leasedTo: null }), OLD.getTime());
    writeAt(dir, 'control-leased.json', JSON.stringify({ id: 'h', leasedTo: 'node-1' }), OLD.getTime());
    const { result } = captureLog(() => listUnleasedOld(dir, NOW));
    assert.deepEqual(result, [target]);
  });
});

test('leasedTo empty string: the record is treated as unleased and included', () => {
  withTempDir((dir) => {
    const target = writeAt(dir, 'empty-leased.json', JSON.stringify({ id: 'g', leasedTo: '' }), OLD.getTime());
    writeAt(dir, 'control-leased.json', JSON.stringify({ id: 'h', leasedTo: 'node-1' }), OLD.getTime());
    const { result } = captureLog(() => listUnleasedOld(dir, NOW));
    assert.deepEqual(result, [target]);
  });
});

test('leasedTo non-empty string: the record is treated as leased and excluded', () => {
  withTempDir((dir) => {
    writeAt(dir, 'leased.json', JSON.stringify({ id: 'g', leasedTo: 'node-1' }), OLD.getTime());
    const unleased = writeAt(dir, 'control-unleased.json', JSON.stringify({ id: 'h' }), OLD.getTime());
    const { result } = captureLog(() => listUnleasedOld(dir, NOW));
    assert.deepEqual(result, [unleased]);
  });
});

// Non-object JSON guard: listUnleasedOld (src/unleased-pending-report.js:29) only lists object records.
test('non-object JSON (null, 42, "text") is not listed; an object record is', () => {
  withTempDir((dir) => {
    writeAt(dir, 'null.json', 'null', OLD.getTime());
    writeAt(dir, 'number.json', '42', OLD.getTime());
    writeAt(dir, 'string.json', '"text"', OLD.getTime());
    const object = writeAt(dir, 'object.json', '{"id":"i"}', OLD.getTime());
    const { result } = captureLog(() => listUnleasedOld(dir, NOW));
    assert.deepEqual(result, [object]);
  });
});

// Directory guard: listUnleasedOld (src/unleased-pending-report.js:23) skips non-files.
// Note: if that guard is removed, readFileSync throws EISDIR and the catch skips the entry, so this test
// does not fail on that removal. It still pins that a directory named *.json is never listed.
test('a directory named *.json is not listed; an old unleased file beside it is', () => {
  withTempDir((dir) => {
    const subdir = path.join(dir, 'dir.json');
    fs.mkdirSync(subdir);
    fs.utimesSync(subdir, OLD, OLD);
    const object = writeAt(dir, 'object.json', '{"id":"i"}', OLD.getTime());
    const { result } = captureLog(() => listUnleasedOld(dir, NOW));
    assert.deepEqual(result, [object]);
  });
});

// Constant guard: this checks OLD_AFTER_MS itself, not a listUnleasedOld check.
test('OLD_AFTER_MS equals 24 hours (constant guard, not a listUnleasedOld check)', () => {
  assert.equal(OLD_AFTER_MS, 24 * 60 * 60 * 1000);
});
