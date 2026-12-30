'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Run: node --test src/unleased-pending-report.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { listUnleasedOld } = require('./unleased-pending-report.js');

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
