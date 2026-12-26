'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'dispatch-cleanup.js');

function entry(taskId) {
  return { id: crypto.randomUUID(), taskId, project: 'agent-manager', laneTypes: ['node'], size: 'normal', reason: 'test' };
}

// Runs the CLI against a temp queue file. The real ~/.local/state queue is never touched.
function runCleanup(queueFile, taskId) {
  return spawnSync(process.execPath, [CLI, taskId], {
    env: { ...process.env, AGENT_MANAGER_DISPATCH_QUEUE: queueFile },
    encoding: 'utf8',
  });
}

function tempQueueFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-cleanup-'));
  return path.join(dir, 'dispatch-queue.json');
}

test('cleanup removes the task entry and keeps the other entries in order', () => {
  const queueFile = tempQueueFile();
  const before = entry('HUB0001');
  const target = entry('T-1');
  const after = entry('HUB0002');
  fs.writeFileSync(queueFile, JSON.stringify([before, target, after]));

  const r = runCleanup(queueFile, 'T-1');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(queueFile, 'utf8')), [before, after]);
});

test('entries for other tasks stay unchanged and in order after cleanup', () => {
  const queueFile = tempQueueFile();
  const a = entry('HUB0001');
  const b = entry('T-1');
  const c = entry('HUB0002');
  const d = entry('HUB0004');
  fs.writeFileSync(queueFile, JSON.stringify([a, b, c, d]));

  const r = runCleanup(queueFile, 'T-1');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(queueFile, 'utf8')), [a, c, d]);
});

test('a missing queue file exits 0 and creates nothing', () => {
  const queueFile = tempQueueFile();

  const r = runCleanup(queueFile, 'T-1');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(queueFile), false);
});

test('running cleanup twice for the same task is a no-op the second time', () => {
  const queueFile = tempQueueFile();
  const keep = entry('HUB0003');
  fs.writeFileSync(queueFile, JSON.stringify([entry('T-2'), keep]));

  assert.equal(runCleanup(queueFile, 'T-2').status, 0);
  const once = fs.readFileSync(queueFile, 'utf8');
  const second = runCleanup(queueFile, 'T-2');
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(queueFile, 'utf8'), once);
  assert.deepEqual(JSON.parse(once), [keep]);
});
