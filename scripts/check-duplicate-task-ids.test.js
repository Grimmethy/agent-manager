'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CHECKER = path.resolve(__dirname, 'check-duplicate-task-ids.js');

// Build a minimal queue root: <tmp>/queue/<state>/<taskId>.json
function buildQueueRoot(fixture) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-checker-'));
  const queueDir = path.join(root, 'queue');
  for (const [state, taskIds] of Object.entries(fixture)) {
    const stateDir = path.join(queueDir, state);
    fs.mkdirSync(stateDir, { recursive: true });
    for (const id of taskIds) {
      fs.writeFileSync(path.join(stateDir, `${id}.json`), JSON.stringify({ id }));
    }
  }
  return root;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function runChecker(queueRoot) {
  const result = spawnSync(process.execPath, [CHECKER, queueRoot], {
    encoding: 'utf8',
  });
  return {
    code: result.status ?? result.error?.code ?? 1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

test('exits non-zero and reports the duplicate id when the same id is in two states', () => {
  const tmp = buildQueueRoot({
    pending: ['HUB0001-test-task', 'HUB0002-unique'],
    blocked: ['HUB0001-test-task'],
  });
  try {
    const out = runChecker(tmp);
    assert.ok(out.code !== 0, `expected non-zero exit, got ${out.code}`);
    assert.ok(
      out.stdout.includes('HUB0001-test-task'),
      `expected output to mention the duplicate id, got: ${out.stdout}`
    );
  } finally {
    cleanup(tmp);
  }
});

test('exits 0 and prints no duplicates when every id is unique across states', () => {
  const tmp = buildQueueRoot({
    pending: ['HUB0010-only-in-pending'],
    blocked: ['HUB0011-only-in-blocked'],
  });
  try {
    const out = runChecker(tmp);
    assert.equal(out.code, 0, `expected exit 0, got ${out.code}: ${out.stderr}`);
    assert.ok(
      !out.stdout.includes('Found'),
      `expected no "Found" line, got: ${out.stdout}`
    );
  } finally {
    cleanup(tmp);
  }
});

test('exits 2 when no queue root is supplied', () => {
  const out = runChecker(null);
  assert.equal(out.code, 2);
});

test('exits 2 when the queue root does not exist', () => {
  const out = runChecker('/nonexistent/queue/root/xyz');
  assert.equal(out.code, 2);
});

test('reports an id duplicated across three states', () => {
  const tmp = buildQueueRoot({
    pending: ['HUB0099-triple'],
    blocked: ['HUB0099-triple'],
    reviewing: ['HUB0099-triple'],
  });
  try {
    const out = runChecker(tmp);
    assert.ok(out.code !== 0);
    assert.ok(out.stdout.includes('HUB0099-triple'));
    // The "reviewing" directory is not in our known list, so it's silently skipped;
    // we still expect the duplicate between pending and blocked to be reported.
    const lines = out.stdout.split('\n').filter(Boolean);
    const dupLine = lines.find((l) => l.includes('HUB0099-triple'));
    assert.ok(dupLine, `expected a line mentioning the triple-duplicated id: ${out.stdout}`);
    assert.ok(
      dupLine.includes('pending') && dupLine.includes('blocked'),
      `expected the dup line to list pending and blocked, got: ${dupLine}`
    );
  } finally {
    cleanup(tmp);
  }
});
