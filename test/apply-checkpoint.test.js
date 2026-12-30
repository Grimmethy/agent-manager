'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { beginWrite, completeWrite, readPendingWrite } = require('../src/apply-checkpoint.js');

function makeTmpdir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `hub1220-${label}-`));
}

test('beginWrite persists a record and readPendingWrite returns it', () => {
  const base = makeTmpdir('cp-1');
  const checkpoint = path.join(base, 'cp.json');
  try {
    beginWrite(checkpoint, { target: 'a.json', tmpPath: 'a.json.tmp' });
    const raw = fs.readFileSync(checkpoint, 'utf8');
    assert.strictEqual(raw, JSON.stringify({ target: 'a.json', tmpPath: 'a.json.tmp' }, null, 2));
    const rec = readPendingWrite(checkpoint);
    assert.deepStrictEqual(rec, { target: 'a.json', tmpPath: 'a.json.tmp' });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('simulated crash after beginWrite leaves readPendingWrite returning the record; target is untouched', () => {
  const base = makeTmpdir('cp-2');
  const checkpoint = path.join(base, 'cp.json');
  const target = path.join(base, 'a.json');
  try {
    // Pre-populate the target so we can confirm the checkpoint module never touched it.
    fs.writeFileSync(target, 'original contents');
    beginWrite(checkpoint, { target: 'a.json', tmpPath: 'a.json.tmp' });
    // Simulate a crash: do NOT call completeWrite, do NOT touch the target.
    const rec = readPendingWrite(checkpoint);
    assert.deepStrictEqual(rec, { target: 'a.json', tmpPath: 'a.json.tmp' });
    // The target file is either its old contents or fully new -- never partial.
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'original contents');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('completeWrite makes readPendingWrite return null', () => {
  const base = makeTmpdir('cp-3');
  const checkpoint = path.join(base, 'cp.json');
  try {
    beginWrite(checkpoint, { target: 'a.json', tmpPath: 'a.json.tmp' });
    completeWrite(checkpoint);
    const raw = fs.readFileSync(checkpoint, 'utf8');
    assert.strictEqual(raw, JSON.stringify({ target: null, tmpPath: null }, null, 2));
    const rec = readPendingWrite(checkpoint);
    assert.strictEqual(rec, null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('readPendingWrite on a missing checkpoint file returns null', () => {
  const base = makeTmpdir('cp-4');
  const checkpoint = path.join(base, 'cp.json');
  try {
    assert.strictEqual(readPendingWrite(checkpoint), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
