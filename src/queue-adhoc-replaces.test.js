'use strict';

// Tests for the --replaces flag in src/queue-adhoc-submit.js and the normalizeReplaces /
// resolveReplaces behaviour in src/queue-adhoc-task.js, plus the hub-child non-inheritance
// contract in src/apply-adhoc-diff.js. Each test gets a fresh temp pipelineDir under os.tmpdir()
// and cleans it up afterwards.
//
// Run: node --test src/queue-adhoc-replaces.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const SUBMIT = path.join(REPO_ROOT, 'src', 'queue-adhoc-submit.js');
const APPLY_DIFF = path.join(REPO_ROOT, 'src', 'apply-adhoc-diff.js');

function makePipelineDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-adhoc-replaces-'));
  // task-domains.json is required by queueAdhocTask
  fs.writeFileSync(path.join(dir, 'task-domains.json'), JSON.stringify({ adhoc: {}, default: {} }));
  // queue/ states the library searches
  for (const s of ['pending', 'review', 'approved', 'blocked', 'done', 'coordinating']) {
    fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  }
  fs.mkdirSync(path.join(dir, 'queue', 'adhoc'), { recursive: true });
  return dir;
}

function cleanup(dir) {
  // recursive rimraf via a small helper
  function rm(p) {
    const s = fs.statSync(p);
    if (s.isDirectory()) {
      for (const entry of fs.readdirSync(p, { withFileTypes: true })) rm(path.join(p, entry.name));
      fs.rmdirSync(p);
    } else {
      fs.unlinkSync(p);
    }
  }
  try { rm(dir); } catch { /* best effort */ }
}

// Helper: build the JSON argv[2] payload for the submit CLI.
function submitArgs(payload, extraFlags = []) {
  const args = [process.execPath, SUBMIT, JSON.stringify(payload), ...extraFlags];
  return { args, env: { ...process.env } };
}

test('single valid ID: replaces [id] is written to the queued task', () => {
  const pipelineDir = makePipelineDir();
  try {
    // Seed a target task so resolveReplaces accepts it.
    fs.writeFileSync(path.join(pipelineDir, 'queue', 'pending', 'existing-123.json'), JSON.stringify({ id: 'existing-123' }));

    const { args } = submitArgs(
      { title: 't', promptContext: 'c', pipelineDir },
      ['--replaces', 'existing-123'],
    );
    const result = spawnSync(args[0], args.slice(1), { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: REPO_ROOT } });
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const out = JSON.parse(result.stdout.trim());

    const record = JSON.parse(fs.readFileSync(out.filePath, 'utf8'));
    assert.deepEqual(record.replaces, ['existing-123']);
  } finally {
    cleanup(pipelineDir);
  }
});

test('"A,B" plus --replaces B plus --replaces C yields ["A","B","C"]', () => {
  const pipelineDir = makePipelineDir();
  try {
    for (const id of ['A', 'B', 'C']) {
      fs.writeFileSync(path.join(pipelineDir, 'queue', 'pending', `${id}.json`), JSON.stringify({ id }));
    }

    const { args } = submitArgs(
      { title: 't', promptContext: 'c', pipelineDir, replaces: 'A,B' },
      ['--replaces', 'B', '--replaces', 'C'],
    );
    const result = spawnSync(args[0], args.slice(1), { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: REPO_ROOT } });
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const out = JSON.parse(result.stdout.trim());
    const record = JSON.parse(fs.readFileSync(out.filePath, 'utf8'));
    // normalizeReplaces dedupes first-seen; A and B come from payload, C from flag. B is duplicated
    // (payload + flag) but should appear only once in first-seen order.
    assert.deepEqual(record.replaces, ['A', 'B', 'C']);
  } finally {
    cleanup(pipelineDir);
  }
});

test('an ID found only under done/_archived/<date>/ is accepted', () => {
  const pipelineDir = makePipelineDir();
  try {
    const archiveDate = '2026-11';
    const archiveDir = path.join(pipelineDir, 'done', '_archived', archiveDate);
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(path.join(archiveDir, 'archived-456.json'), JSON.stringify({ id: 'archived-456' }));

    const { args } = submitArgs(
      { title: 't', promptContext: 'c', pipelineDir },
      ['--replaces', 'archived-456'],
    );
    const result = spawnSync(args[0], args.slice(1), { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: REPO_ROOT } });
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const out = JSON.parse(result.stdout.trim());
    const record = JSON.parse(fs.readFileSync(out.filePath, 'utf8'));
    assert.deepEqual(record.replaces, ['archived-456']);
  } finally {
    cleanup(pipelineDir);
  }
});

test('a missing archive folder does not throw', () => {
  const pipelineDir = makePipelineDir();
  try {
    // done/ exists but _archived/ does not.
    fs.mkdirSync(path.join(pipelineDir, 'done'), { recursive: true });
    // Seed a target in pending so we have a valid ID to pass.
    fs.writeFileSync(path.join(pipelineDir, 'queue', 'pending', 'ok-789.json'), JSON.stringify({ id: 'ok-789' }));

    const { args } = submitArgs(
      { title: 't', promptContext: 'c', pipelineDir },
      ['--replaces', 'ok-789'],
    );
    const result = spawnSync(args[0], args.slice(1), { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: REPO_ROOT } });
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const out = JSON.parse(result.stdout.trim());
    const record = JSON.parse(fs.readFileSync(out.filePath, 'utf8'));
    assert.deepEqual(record.replaces, ['ok-789']);
  } finally {
    cleanup(pipelineDir);
  }
});

test('unknown IDs X and Y reject with one error naming both and create no new task file', () => {
  const pipelineDir = makePipelineDir();
  try {
    const { args } = submitArgs(
      { title: 't', promptContext: 'c', pipelineDir },
      ['--replaces', 'X,Y'],
    );
    const result = spawnSync(args[0], args.slice(1), { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: REPO_ROOT } });
    assert.notEqual(result.status, 0, 'expected non-zero exit');
    assert.match(result.stderr, /X/, `stderr should name X: ${result.stderr}`);
    assert.match(result.stderr, /Y/, `stderr should name Y: ${result.stderr}`);
    // No adhoc task file was created.
    const adhocDir = path.join(pipelineDir, 'queue', 'adhoc');
    const files = fs.readdirSync(adhocDir);
    assert.equal(files.length, 0, `expected no files, got: ${files.join(', ')}`);
  } finally {
    cleanup(pipelineDir);
  }
});

test('queueSubTasks child has no replaces key when parent has one', () => {
  // Confirm the queueSubTasks signature before writing the test body.
  const src = fs.readFileSync(APPLY_DIFF, 'utf8');
  const sigMatch = /function queueSubTasks\(([^)]+)\)/.exec(src);
  assert.ok(sigMatch, 'queueSubTasks signature not found in apply-adhoc-diff.js');
  assert.equal(sigMatch[1].trim(), 'rawSubTasks, pipelineDir, parentTaskId, parentTask');

  const pipelineDir = makePipelineDir();
  try {
    const { queueSubTasks } = require(APPLY_DIFF);
    // Queue a parent task file so queueSubTasks can read parentTask from disk.
    const parentDir = path.join(pipelineDir, 'queue', 'adhoc');
    fs.mkdirSync(parentDir, { recursive: true });
    const parentId = 'adhoc-parent-test';
    fs.writeFileSync(
      path.join(parentDir, `${parentId}.json`),
      JSON.stringify({ id: parentId, replaces: ['some-existing-id'] }),
    );
    // Also seed a valid target for resolveReplaces (the parent's replaces is not resolved by
    // queueSubTasks, but the library path may still probe). Actually queueSubTasks does NOT call
    // resolveReplaces on the parent's replaces; it only writes child records. But the parent's
    // file must exist for queueSubTasks to read it.
    // Seed a "existing" target so any resolve call would pass (defensive).
    fs.writeFileSync(path.join(pipelineDir, 'queue', 'pending', 'some-existing-id.json'), '{}');

    const rawSubTasks = [
      { title: 'piece one', rawText: 'do thing one' },
      { title: 'piece two', rawText: 'do thing two' },
    ];
    queueSubTasks(rawSubTasks, pipelineDir, parentId, null);

    // Each child file should NOT have a `replaces` key.
    const childFiles = fs.readdirSync(parentDir).filter((f) => f !== `${parentId}.json`);
    assert.ok(childFiles.length >= 2, `expected at least 2 child files, got ${childFiles.length}: ${childFiles.join(', ')}`);
    for (const childFile of childFiles) {
      const child = JSON.parse(fs.readFileSync(path.join(parentDir, childFile), 'utf8'));
      assert.ok(!('replaces' in child), `${childFile} should not have a replaces key; got keys: ${Object.keys(child).join(', ')}`);
    }
  } finally {
    cleanup(pipelineDir);
  }
});

test('spawned submit CLI forwards --replaces, dedupes, and exits non-zero with missing ID on stderr', () => {
  const pipelineDir = makePipelineDir();
  try {
    // Seed targets: A in pending, B in review.
    fs.writeFileSync(path.join(pipelineDir, 'queue', 'pending', 'A.json'), JSON.stringify({ id: 'A' }));
    fs.writeFileSync(path.join(pipelineDir, 'queue', 'review', 'B.json'), JSON.stringify({ id: 'B' }));

    // Case 1: forwards and dedupes.
    const { args: args1 } = submitArgs(
      { title: 't', promptContext: 'c', pipelineDir, replaces: 'A,B' },
      ['--replaces', 'B,A,C'], // C does not exist -- this should fail
    );
    const r1 = spawnSync(args1[0], args1.slice(1), { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: REPO_ROOT } });
    // C is unknown, so this should exit non-zero.
    assert.notEqual(r1.status, 0, 'expected non-zero exit when C is unknown');
    assert.match(r1.stderr, /C/, `stderr should name C: ${r1.stderr}`);

    // Case 2: all targets valid, dedupes B (in both payload and flag).
    const { args: args2 } = submitArgs(
      { title: 't', promptContext: 'c', pipelineDir, replaces: 'A,B' },
      ['--replaces', 'B'],
    );
    const r2 = spawnSync(args2[0], args2.slice(1), { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: REPO_ROOT } });
    assert.equal(r2.status, 0, `stderr: ${r2.stderr}`);
    const out2 = JSON.parse(r2.stdout.trim());
    const record2 = JSON.parse(fs.readFileSync(out2.filePath, 'utf8'));
    // Payload A,B then flag B -> deduped to [A, B].
    assert.deepEqual(record2.replaces, ['A', 'B']);
  } finally {
    cleanup(pipelineDir);
  }
});

test('trailing --replaces with no value exits 1 with --replaces in the message', () => {
  const pipelineDir = makePipelineDir();
  try {
    const { args } = submitArgs(
      { title: 't', promptContext: 'c', pipelineDir },
      ['--replaces'],
    );
    const result = spawnSync(args[0], args.slice(1), { encoding: 'utf8', env: { ...process.env, AGENT_MANAGER_REPO_ROOT: REPO_ROOT } });
    assert.notEqual(result.status, 0, 'expected non-zero exit for trailing --replaces');
    assert.match(result.stderr, /--replaces/, `stderr should mention --replaces: ${result.stderr}`);
  } finally {
    cleanup(pipelineDir);
  }
});
