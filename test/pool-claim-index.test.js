'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { needsScan, markDirty, recordScan } = require('../src/pool-claim-index.js');

// Simple signature generator for tests (not part of the public API).
function testSignature(project) {
  const crypto = require('node:crypto');
  return crypto.createHash('sha256').update(`${project}:${Date.now()}`).digest('hex');
}

// Helper: create a temp directory and set the env var to point at a file inside it.
// Returns { dir, stateFile, restoreEnv } so tests can clean up.
function createTempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-claim-index-test-'));
  const stateFile = path.join(dir, 'state.json');
  const originalEnv = process.env.AGENT_MANAGER_POOL_CLAIM_INDEX_FILE;
  process.env.AGENT_MANAGER_POOL_CLAIM_INDEX_FILE = stateFile;

  return {
    dir,
    stateFile,
    restoreEnv() {
      if (originalEnv === undefined) {
        delete process.env.AGENT_MANAGER_POOL_CLAIM_INDEX_FILE;
      } else {
        process.env.AGENT_MANAGER_POOL_CLAIM_INDEX_FILE = originalEnv;
      }
    },
    cleanup() {
      try {
        fs.rmSync(this.dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    },
  };
}

test('needsScan: 20 calls with no markDirty produce exactly one true', () => {
  const helper = createTempStateFile();
  try {
    const projects = ['project-a', 'project-b'];
    const now = Date.now();

    // First call: state file missing -> true.
    assert.equal(needsScan(projects, now), true);

    // Record a scan for both projects.
    const sigA = testSignature('project-a');
    const sigB = testSignature('project-b');
    recordScan('project-a', sigA);
    recordScan('project-b', sigB);

    // Next 19 calls: all false (state is valid, no dirty, signatures recorded).
    let trueCount = 0;
    for (let i = 0; i < 19; i++) {
      if (needsScan(projects, now)) {
        trueCount++;
      }
    }
    assert.equal(trueCount, 0, 'Expected 0 true calls after recording scans');
  } finally {
    helper.restoreEnv();
    helper.cleanup();
  }
});

test('needsScan: one markDirty produces exactly one more true', () => {
  const helper = createTempStateFile();
  try {
    const projects = ['project-a'];
    const now = Date.now();

    // Initial state: missing -> true.
    assert.equal(needsScan(projects, now), true);

    // Record scan to clear the dirty flag.
    const sigA = testSignature('project-a');
    recordScan('project-a', sigA);

    // Now mark dirty.
    markDirty('project-a');

    // needsScan should return true because of the dirty flag.
    assert.equal(needsScan(projects, now), true);

    // Record another scan to clear it.
    const sigA2 = testSignature('project-a');
    recordScan('project-a', sigA2);

    // Now needsScan should return false.
    assert.equal(needsScan(projects, now), false);
  } finally {
    helper.restoreEnv();
    helper.cleanup();
  }
});

test('corrupt state file triggers one rescan and leaves a valid file behind', () => {
  const helper = createTempStateFile();
  try {
    const projects = ['project-a'];
    const now = Date.now();

    // Write valid state first.
    const sigA = testSignature('project-a');
    recordScan('project-a', sigA);

    // Corrupt the state file by writing invalid JSON.
    fs.writeFileSync(helper.stateFile, '{invalid json', 'utf8');

    // needsScan should return true (corrupt state).
    assert.equal(needsScan(projects, now), true);

    // The corrupt file should be archived.
    const corruptFiles = fs.readdirSync(helper.dir).filter((f) => f.startsWith('state.json.corrupt-'));
    assert.equal(corruptFiles.length, 1, 'Expected one archived corrupt file');

    // The state file no longer exists (was renamed to corrupt archive).
    assert.equal(fs.existsSync(helper.stateFile), false, 'State file should be gone after corruption');

    // recordScan should work and produce a valid state.
    const sigA2 = testSignature('project-a');
    recordScan('project-a', sigA2);

    const finalRaw = fs.readFileSync(helper.stateFile, 'utf8');
    const finalParsed = JSON.parse(finalRaw);
    assert.equal(finalParsed['project-a'].dirty, false);
    assert.equal(finalParsed['project-a'].signature, sigA2);
  } finally {
    helper.restoreEnv();
    helper.cleanup();
  }
});

test('write failure: markDirty throws when path is invalid', () => {
  const helper = createTempStateFile();
  try {
    // Point at a path whose parent is a regular file (not a directory).
    const invalidPath = path.join(helper.dir, 'subdir', 'state.json');
    process.env.AGENT_MANAGER_POOL_CLAIM_INDEX_FILE = invalidPath;

    // Creating a regular file at the parent so mkdirSync can't create the directory.
    const parentFile = path.join(helper.dir, 'subdir');
    fs.writeFileSync(parentFile, 'I am a file, not a directory', 'utf8');

    assert.throws(
      () => markDirty('project-a'),
      (err) => err instanceof Error && err.code !== undefined
    );
  } finally {
    helper.restoreEnv();
    helper.cleanup();
  }
});
