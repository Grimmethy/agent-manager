'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readJson, loadState } = require('../src/abandoned-recheck.js');

function captureWarn(fn) {
  const orig = console.warn;
  const msgs = [];
  console.warn = (...a) => msgs.push(a.join(' '));
  try { return { result: fn(), msgs }; } finally { console.warn = orig; }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abandoned-recheck-test-'));
}

test('missing file returns null and emits no warning', () => {
  const f = path.join(tmpDir(), 'nope.json');
  const { result, msgs } = captureWarn(() => readJson(f));
  assert.equal(result, null);
  assert.deepEqual(msgs, []);
});

test('truncated JSON returns null and warns with the path', () => {
  const f = path.join(tmpDir(), 'truncated.json');
  fs.writeFileSync(f, '{"scannedAtMs": 12');
  const { result, msgs } = captureWarn(() => readJson(f));
  assert.equal(result, null);
  assert.equal(msgs.length, 1);
  assert.ok(msgs[0].includes(f), msgs[0]);
});

test('unreadable file returns null and warns (skipped when running as root)', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root can read chmod 000 files');
    return;
  }
  const f = path.join(tmpDir(), 'locked.json');
  fs.writeFileSync(f, '{}');
  fs.chmodSync(f, 0o000);
  try {
    const { result, msgs } = captureWarn(() => readJson(f));
    assert.equal(result, null);
    assert.equal(msgs.length, 1);
    assert.ok(msgs[0].includes(f), msgs[0]);
  } finally {
    fs.chmodSync(f, 0o600);
  }
});

test('valid file returns the parsed object', () => {
  const f = path.join(tmpDir(), 'ok.json');
  fs.writeFileSync(f, JSON.stringify({ scannedAtMs: 5, abandoned: ['A'] }));
  const { result, msgs } = captureWarn(() => readJson(f));
  assert.deepEqual(result, { scannedAtMs: 5, abandoned: ['A'] });
  assert.deepEqual(msgs, []);
});

test('loadState on a truncated state file warns with the state path and flags keepFile', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'queue'));
  const stateFile = path.join(dir, 'queue', 'abandoned-recheck-state.json');
  fs.writeFileSync(stateFile, '{"scannedAtMs": 1');
  const { result, msgs } = captureWarn(() => loadState(dir));
  assert.ok(msgs.some((m) => m.includes(stateFile)), msgs.join('\n'));
  assert.equal(result.keepFile, true);
  assert.equal(result.scannedAtMs, 0);
});

test('loadState with no state file emits no warning and does not keepFile', () => {
  const dir = tmpDir();
  const { result, msgs } = captureWarn(() => loadState(dir));
  assert.deepEqual(msgs, []);
  assert.equal(result.keepFile, false);
});
