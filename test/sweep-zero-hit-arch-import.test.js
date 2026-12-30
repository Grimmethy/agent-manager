'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  sweepZeroHitArchImport,
  isZeroHitArchImport,
  isAlreadyNoOp,
  DEFAULT_DIRS,
  ZERO_HITS_REASON,
} = require('../src/sweep-zero-hit-arch-import.js');

// Test helpers
function createTestPipeline() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-test-'));
  const pipelineDir = path.join(tmpDir, 'pipeline');
  const queueDir = path.join(pipelineDir, 'queue');

  // Create directory structure
  for (const dir of DEFAULT_DIRS) {
    fs.mkdirSync(path.join(queueDir, dir), { recursive: true });
  }

  return { pipelineDir, queueDir, tmpDir };
}

function createTask({ id, source, status, history, metadata }) {
  return {
    id: id || `task-${Math.random().toString(36).slice(2)}`,
    source: source || 'arch_import',
    status: status || 'blocked',
    history: history || [],
    metadata: metadata || {},
    blockedReason: 'harness-search returned no results',
  };
}

function writeTask(pipelineDir, dir, task) {
  const filePath = path.join(pipelineDir, 'queue', dir, `${task.id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(task, null, 2));
  return filePath;
}

function readTask(pipelineDir, dir, taskId) {
  const filePath = path.join(pipelineDir, 'queue', dir, `${taskId}.json`);
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function countFiles(pipelineDir, dir) {
  const stateDir = path.join(pipelineDir, 'queue', dir);
  try {
    return fs.readdirSync(stateDir).filter((f) => f.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

test('isZeroHitArchImport: returns true for arch_import with zero hits', () => {
  const task = createTask({
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  });
  assert.equal(isZeroHitArchImport(task), true);
});

test('isZeroHitArchImport: returns false for non-arch_import with zero hits', () => {
  const task = createTask({
    source: 'bugfix',
    history: [{ stage: 'harness-search', detail: '0 result(s)' }],
  });
  assert.equal(isZeroHitArchImport(task), false);
});

test('isZeroHitArchImport: returns false for arch_import with non-zero hits', () => {
  const task = createTask({
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '5 hit(s)' }],
  });
  assert.equal(isZeroHitArchImport(task), false);
});

test('isZeroHitArchImport: returns false for arch_import with no harness-search history', () => {
  const task = createTask({
    source: 'arch_import',
    history: [{ stage: 'triage', detail: 'initial triage' }],
  });
  assert.equal(isZeroHitArchImport(task), false);
});

test('isAlreadyNoOp: returns true for task already closed as no-op with correct reason', () => {
  const task = createTask({
    status: 'no-op',
    metadata: { zeroHitsReason: ZERO_HITS_REASON },
  });
  assert.equal(isAlreadyNoOp(task), true);
});

test('isAlreadyNoOp: returns false for task with no-op status but wrong reason', () => {
  const task = createTask({
    status: 'no-op',
    metadata: { zeroHitsReason: 'some other reason' },
  });
  assert.equal(isAlreadyNoOp(task), false);
});

test('isAlreadyNoOp: returns false for task with different status', () => {
  const task = createTask({
    status: 'blocked',
    metadata: { zeroHitsReason: ZERO_HITS_REASON },
  });
  assert.equal(isAlreadyNoOp(task), false);
});

test('sweepZeroHitArchImport: closes arch_import tasks with zero hits in blocked/', () => {
  const { pipelineDir } = createTestPipeline();

  const task1 = createTask({
    id: 'task-zero-1',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  });
  const task2 = createTask({
    id: 'task-zero-2',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 result(s)' }],
  });

  writeTask(pipelineDir, 'blocked', task1);
  writeTask(pipelineDir, 'blocked', task2);

  const result = sweepZeroHitArchImport(pipelineDir, { dryRun: false });

  assert.equal(result.totalClosed, 2);
  assert.equal(result.perDir.blocked.closed, 2);

  // Verify tasks are closed
  const closed1 = readTask(pipelineDir, 'blocked', 'task-zero-1');
  const closed2 = readTask(pipelineDir, 'blocked', 'task-zero-2');

  assert.equal(closed1.status, 'no-op');
  assert.equal(closed1.metadata.zeroHitsReason, ZERO_HITS_REASON);
  assert.equal(closed2.status, 'no-op');
  assert.equal(closed2.metadata.zeroHitsReason, ZERO_HITS_REASON);

  // Verify history event was added
  const hasNoOpEvent = closed1.history.some((h) => h.stage === 'no-op');
  assert.equal(hasNoOpEvent, true);
});

test('sweepZeroHitArchImport: closes arch_import tasks with zero hits in parked/', () => {
  const { pipelineDir } = createTestPipeline();

  const task = createTask({
    id: 'task-parked-zero',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  });

  writeTask(pipelineDir, 'parked', task);

  const result = sweepZeroHitArchImport(pipelineDir, { dryRun: false });

  assert.equal(result.totalClosed, 1);
  assert.equal(result.perDir.parked.closed, 1);

  const closed = readTask(pipelineDir, 'parked', 'task-parked-zero');
  assert.equal(closed.status, 'no-op');
  assert.equal(closed.metadata.zeroHitsReason, ZERO_HITS_REASON);
});

test('sweepZeroHitArchImport: skips non-arch_import tasks with zero hits', () => {
  const { pipelineDir } = createTestPipeline();

  const nonArchTask = createTask({
    id: 'task-non-arch',
    source: 'bugfix',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  });
  const archTask = createTask({
    id: 'task-arch-zero',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  });

  writeTask(pipelineDir, 'blocked', nonArchTask);
  writeTask(pipelineDir, 'blocked', archTask);

  const result = sweepZeroHitArchImport(pipelineDir, { dryRun: false });

  assert.equal(result.totalClosed, 1);
  assert.equal(result.perDir.blocked.closed, 1);

  // Verify non-arch_import task is unchanged
  const unchanged = readTask(pipelineDir, 'blocked', 'task-non-arch');
  assert.equal(unchanged.status, 'blocked');
});

test('sweepZeroHitArchImport: skips arch_import tasks with non-zero hits', () => {
  const { pipelineDir } = createTestPipeline();

  const task = createTask({
    id: 'task-arch-nonzero',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '5 hit(s)' }],
  });

  writeTask(pipelineDir, 'blocked', task);

  const result = sweepZeroHitArchImport(pipelineDir, { dryRun: false });

  assert.equal(result.totalClosed, 0);
  assert.equal(result.perDir.blocked.closed, 0);

  // Verify task is unchanged
  const unchanged = readTask(pipelineDir, 'blocked', 'task-arch-nonzero');
  assert.equal(unchanged.status, 'blocked');
});

test('sweepZeroHitArchImport: is idempotent - second run closes 0 tasks', () => {
  const { pipelineDir } = createTestPipeline();

  const task = createTask({
    id: 'task-idempotent',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  });

  writeTask(pipelineDir, 'blocked', task);

  // First run
  const result1 = sweepZeroHitArchImport(pipelineDir, { dryRun: false });
  assert.equal(result1.totalClosed, 1);

  // Capture file state after first run
  const filePath = path.join(pipelineDir, 'queue', 'blocked', 'task-idempotent.json');
  const bytesAfterFirst = fs.readFileSync(filePath);

  // Second run
  const result2 = sweepZeroHitArchImport(pipelineDir, { dryRun: false });
  assert.equal(result2.totalClosed, 0);

  // Verify file is byte-identical
  const bytesAfterSecond = fs.readFileSync(filePath);
  assert.deepEqual(bytesAfterFirst, bytesAfterSecond);
});

test('sweepZeroHitArchImport: dry run does not modify files', () => {
  const { pipelineDir } = createTestPipeline();

  const task = createTask({
    id: 'task-dry-run',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  });

  writeTask(pipelineDir, 'blocked', task);
  const originalBytes = fs.readFileSync(path.join(pipelineDir, 'queue', 'blocked', 'task-dry-run.json'));

  const result = sweepZeroHitArchImport(pipelineDir, { dryRun: true });

  assert.equal(result.totalClosed, 0);
  assert.equal(result.perDir.blocked.closed, 0);
  assert.equal(result.perDir.blocked.tasks.length, 1);

  // Verify file is unchanged
  const afterBytes = fs.readFileSync(path.join(pipelineDir, 'queue', 'blocked', 'task-dry-run.json'));
  assert.deepEqual(originalBytes, afterBytes);

  // Verify task status is still blocked
  const taskData = JSON.parse(afterBytes);
  assert.equal(taskData.status, 'blocked');
});

test('sweepZeroHitArchImport: handles missing directories gracefully', () => {
  const { pipelineDir } = createTestPipeline();

  // Remove parked directory
  fs.rmdirSync(path.join(pipelineDir, 'queue', 'parked'), { recursive: true });

  const task = createTask({
    id: 'task-missing-dir',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  });

  writeTask(pipelineDir, 'blocked', task);

  const result = sweepZeroHitArchImport(pipelineDir);

  assert.equal(result.totalClosed, 1);
  assert.ok(result.missingDirs.includes('parked'));
  assert.equal(result.perDir.parked, undefined);
});

test('sweepZeroHitArchImport: skips tasks already closed as no-op', () => {
  const { pipelineDir } = createTestPipeline();

  const task = createTask({
    id: 'task-already-closed',
    source: 'arch_import',
    status: 'no-op',
    metadata: { zeroHitsReason: ZERO_HITS_REASON },
    history: [
      { stage: 'harness-search', detail: '0 hit(s)' },
      { stage: 'no-op', detail: ZERO_HITS_REASON },
    ],
  });

  writeTask(pipelineDir, 'blocked', task);

  const result = sweepZeroHitArchImport(pipelineDir, { dryRun: false });

  assert.equal(result.totalClosed, 0);
  assert.equal(result.perDir.blocked.skipped, 1);
});

test('sweepZeroHitArchImport: reports correct counts for mixed scenarios', () => {
  const { pipelineDir } = createTestPipeline();

  // blocked/: 2 zero-hit arch_import, 1 non-zero arch_import, 1 non-arch_import
  writeTask(pipelineDir, 'blocked', createTask({
    id: 'blocked-zero-1',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  }));
  writeTask(pipelineDir, 'blocked', createTask({
    id: 'blocked-zero-2',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 result(s)' }],
  }));
  writeTask(pipelineDir, 'blocked', createTask({
    id: 'blocked-nonzero',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '3 hit(s)' }],
  }));
  writeTask(pipelineDir, 'blocked', createTask({
    id: 'blocked-other',
    source: 'bugfix',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  }));

  // parked/: 1 zero-hit arch_import
  writeTask(pipelineDir, 'parked', createTask({
    id: 'parked-zero-1',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  }));

  const result = sweepZeroHitArchImport(pipelineDir, { dryRun: false });

  assert.equal(result.totalClosed, 3);
  assert.equal(result.perDir.blocked.closed, 2);
  assert.equal(result.perDir.blocked.scanned, 4);
  assert.equal(result.perDir.blocked.skipped, 2);
  assert.equal(result.perDir.parked.closed, 1);
  assert.equal(result.perDir.parked.scanned, 1);
  assert.equal(result.perDir.parked.skipped, 0);
});

test('sweepZeroHitArchImport: accepts custom dirs parameter', () => {
  const { pipelineDir } = createTestPipeline();

  // Create a custom directory
  const customDir = 'custom-state';
  fs.mkdirSync(path.join(pipelineDir, 'queue', customDir), { recursive: true });

  writeTask(pipelineDir, customDir, createTask({
    id: 'task-custom',
    source: 'arch_import',
    history: [{ stage: 'harness-search', detail: '0 hit(s)' }],
  }));

  const result = sweepZeroHitArchImport(pipelineDir, { dirs: [customDir] });

  assert.equal(result.totalClosed, 1);
  assert.equal(result.perDir[customDir].closed, 1);
  // blocked and parked should not be in result
  assert.equal(result.perDir.blocked, undefined);
  assert.equal(result.perDir.parked, undefined);
});
