'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLastLedgerLine, shmInodeStats } = require('../src/shm-sweep-status.js');

test('readLastLedgerLine returns null when the ledger is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shm-ledger-test-'));
  try {
    const ledgerPath = path.join(dir, 'nonexistent-ledger.jsonl');
    const result = readLastLedgerLine(ledgerPath);
    assert.equal(result, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readLastLedgerLine returns values from a single-line ledger', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shm-ledger-test-'));
  try {
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    const line = JSON.stringify({
      timestamp: 1234567890,
      removed: 5,
      inodesBefore: 100,
      inodesAfter: 95,
      errors: 0,
    });
    fs.writeFileSync(ledgerPath, line + '\n', 'utf8');

    const result = readLastLedgerLine(ledgerPath);
    assert.deepEqual(result, {
      lastRun: 1234567890,
      removed: 5,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readLastLedgerLine returns values from the last line of a multi-line ledger', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shm-ledger-test-'));
  try {
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    const lines = [
      JSON.stringify({ timestamp: 1000, removed: 1 }),
      JSON.stringify({ timestamp: 2000, removed: 2 }),
      JSON.stringify({ timestamp: 3000, removed: 3 }),
    ];
    fs.writeFileSync(ledgerPath, lines.join('\n') + '\n', 'utf8');

    const result = readLastLedgerLine(ledgerPath);
    assert.deepEqual(result, {
      lastRun: 3000,
      removed: 3,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shmInodeStats returns numeric inode totals for /dev/shm', () => {
  const result = shmInodeStats('/dev/shm');
  assert.equal(typeof result.inodesTotal, 'number');
  assert.equal(typeof result.inodesFree, 'number');
  assert.ok(result.inodesTotal > 0, 'inodesTotal should be positive');
  assert.ok(result.inodesFree >= 0, 'inodesFree should be non-negative');
});

test('shmInodeStats returns nulls on error for nonexistent path', () => {
  const result = shmInodeStats('/nonexistent-shm-path-that-does-not-exist');
  assert.deepEqual(result, {
    inodesTotal: null,
    inodesFree: null,
  });
});

test('readLastLedgerLine throws on malformed JSON in last line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shm-ledger-test-'));
  try {
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    // Write a valid first line, then a malformed last line
    const lines = [
      JSON.stringify({ timestamp: 1000, removed: 1 }),
      '{bad json',
    ];
    fs.writeFileSync(ledgerPath, lines.join('\n') + '\n', 'utf8');

    assert.throws(() => {
      readLastLedgerLine(ledgerPath);
    }, /SyntaxError/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
