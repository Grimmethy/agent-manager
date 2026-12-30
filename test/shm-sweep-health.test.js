'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the shmSweep key in the health handler response (src/health-metrics.js).
//
// Covers three ledger states:
//   (1) Missing ledger file -> lastRun null, removed 0
//   (2) One ledger line -> lastRun from timestamp, removed from removed field
//   (3) Several ledger lines -> last line used (most recent)
//
// Each case asserts shmSweep has all four required keys: lastRun, removed, inodesFree, inodesTotal.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { healthHandler } = require('../src/health-metrics.js');

function makeTempLedger(dir, lines) {
  const ledgerPath = path.join(dir, 'shm-sweep-ledger.jsonl');
  fs.writeFileSync(ledgerPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return ledgerPath;
}

test('Missing ledger: shmSweep has lastRun null, removed 0, and inode numbers', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-shm-sweep-'));
  try {
    const result = healthHandler({
      pipelineDir: tmpDir,
      env: { AGENT_MANAGER_SHM_LEDGER: path.join(tmpDir, 'nonexistent.jsonl') },
    });
    assert.ok(result.shmSweep, 'shmSweep key must exist');
    assert.strictEqual(result.shmSweep.lastRun, null, 'lastRun should be null for missing ledger');
    assert.strictEqual(result.shmSweep.removed, 0, 'removed should be 0 for missing ledger');
    assert.ok(typeof result.shmSweep.inodesFree === 'number', 'inodesFree must be a number');
    assert.ok(typeof result.shmSweep.inodesTotal === 'number', 'inodesTotal must be a number');
    // All four keys present
    assert.deepStrictEqual(
      Object.keys(result.shmSweep).sort(),
      ['inodesFree', 'inodesTotal', 'lastRun', 'removed'],
      'shmSweep must have exactly four keys'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('One ledger line: shmSweep uses that line for lastRun and removed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-shm-sweep-'));
  try {
    const ledgerPath = makeTempLedger(tmpDir, [
      { timestamp: '2026-12-01T10:00:00Z', removed: 5, inodesBefore: { free: 100, total: 1000 }, inodesAfter: { free: 105, total: 1000 } },
    ]);
    const result = healthHandler({
      pipelineDir: tmpDir,
      env: { AGENT_MANAGER_SHM_LEDGER: ledgerPath },
    });
    assert.ok(result.shmSweep, 'shmSweep key must exist');
    assert.strictEqual(result.shmSweep.lastRun, '2026-12-01T10:00:00Z', 'lastRun should match ledger timestamp');
    assert.strictEqual(result.shmSweep.removed, 5, 'removed should match ledger count');
    assert.ok(typeof result.shmSweep.inodesFree === 'number', 'inodesFree must be a number');
    assert.ok(typeof result.shmSweep.inodesTotal === 'number', 'inodesTotal must be a number');
    assert.deepStrictEqual(
      Object.keys(result.shmSweep).sort(),
      ['inodesFree', 'inodesTotal', 'lastRun', 'removed'],
      'shmSweep must have exactly four keys'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Several ledger lines: only the last line is used for lastRun and removed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-shm-sweep-'));
  try {
    const ledgerPath = makeTempLedger(tmpDir, [
      { timestamp: '2026-11-30T08:00:00Z', removed: 2, inodesBefore: { free: 90, total: 1000 }, inodesAfter: { free: 92, total: 1000 } },
      { timestamp: '2026-12-01T09:00:00Z', removed: 3, inodesBefore: { free: 92, total: 1000 }, inodesAfter: { free: 95, total: 1000 } },
      { timestamp: '2026-12-02T10:00:00Z', removed: 7, inodesBefore: { free: 95, total: 1000 }, inodesAfter: { free: 102, total: 1000 } },
    ]);
    const result = healthHandler({
      pipelineDir: tmpDir,
      env: { AGENT_MANAGER_SHM_LEDGER: ledgerPath },
    });
    assert.ok(result.shmSweep, 'shmSweep key must exist');
    assert.strictEqual(result.shmSweep.lastRun, '2026-12-02T10:00:00Z', 'lastRun should be from the LAST line');
    assert.strictEqual(result.shmSweep.removed, 7, 'removed should be from the LAST line');
    assert.ok(typeof result.shmSweep.inodesFree === 'number', 'inodesFree must be a number');
    assert.ok(typeof result.shmSweep.inodesTotal === 'number', 'inodesTotal must be a number');
    assert.deepStrictEqual(
      Object.keys(result.shmSweep).sort(),
      ['inodesFree', 'inodesTotal', 'lastRun', 'removed'],
      'shmSweep must have exactly four keys'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
