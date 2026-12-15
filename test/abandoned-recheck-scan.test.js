'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanForAbandoned } = require('../src/abandoned-recheck.js');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abandoned-scan-test-'));
}

test('nonexistent doneDir returns ok:false with doneDir and error, and leaves scannedAtMs unchanged', () => {
  const root = tmpRoot();
  try {
    const doneDir = path.join(root, 'queue', 'done'); // does not exist
    const st = { scannedAtMs: 12345, abandoned: [], checked: {} };
    const res = scanForAbandoned(doneDir, st);
    assert.equal(res.ok, false);
    assert.equal(res.doneDir, doneDir);
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0);
    assert.equal(st.scannedAtMs, 12345);
    assert.equal(fs.existsSync(doneDir), false, 'scan must not create queue/done');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unreadable doneDir returns ok:false and leaves scannedAtMs unchanged (skipped when running as root)', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root can read chmod 000 directories');
    return;
  }
  const root = tmpRoot();
  const doneDir = path.join(root, 'done');
  fs.mkdirSync(doneDir);
  fs.chmodSync(doneDir, 0o000);
  try {
    const st = { scannedAtMs: 999, abandoned: [], checked: {} };
    const res = scanForAbandoned(doneDir, st);
    assert.equal(res.ok, false);
    assert.equal(res.doneDir, doneDir);
    assert.equal(st.scannedAtMs, 999);
  } finally {
    fs.chmodSync(doneDir, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readable populated doneDir returns ok:true and updates st.abandoned', () => {
  const root = tmpRoot();
  try {
    const doneDir = path.join(root, 'done');
    fs.mkdirSync(doneDir);
    fs.writeFileSync(path.join(doneDir, 'A.json'), JSON.stringify({ terminalDisposition: 'abandoned' }));
    fs.writeFileSync(path.join(doneDir, 'B.json'), JSON.stringify({ terminalDisposition: 'merged' }));
    const st = { scannedAtMs: 0, abandoned: [], checked: {} };
    const res = scanForAbandoned(doneDir, st);
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(st.abandoned, ['A']);
    assert.ok(st.scannedAtMs > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
