'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { sharedInstancesDir } = require('../src/instances-dir.js');
const { reclaimBorrowedTickOrphan, reclaimRetiredLaneDrafts } = require('../src/reclaim-orphaned-drafts.js');

const SCRIPT = path.join(__dirname, '..', 'src', 'reclaim-orphaned-drafts.js');
const OLD_AT = new Date(Date.now() - 3 * 3600 * 1000).toISOString();

function makePipeline() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'reclaim-borrowed-'));
}

function writeDraft(pipelineDir, instanceId, taskId) {
  const dir = path.join(pipelineDir, 'queue', 'drafting', instanceId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${taskId}.json`);
  fs.writeFileSync(file, JSON.stringify({ id: taskId, history: [{ stage: 'draft-started', at: OLD_AT }] }, null, 2));
  return file;
}

function writeHeartbeat(pipelineDir, instanceId, data) {
  const dir = sharedInstancesDir(pipelineDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${instanceId}.json`), JSON.stringify(data));
}

test('live lane orphan in a borrowed project is reclaimed with history event', () => {
  const pipelineDir = makePipeline();
  const instanceId = 'worker-3090';
  const taskId = 'task-orphan-1';
  const src = writeDraft(pipelineDir, instanceId, taskId);
  writeHeartbeat(pipelineDir, instanceId, { instanceId, pid: process.pid, currentTaskId: 'some-other-task' });

  const result = reclaimBorrowedTickOrphan({ pipelineDir, instanceId, taskId });
  assert.deepStrictEqual(result, { reclaimed: 1 });
  assert.strictEqual(fs.existsSync(src), false);

  const dest = path.join(pipelineDir, 'queue', 'pending', `${taskId}.json`);
  assert.ok(fs.existsSync(dest), 'file moved to queue/pending/');
  const task = JSON.parse(fs.readFileSync(dest, 'utf8'));
  const last = task.history[task.history.length - 1];
  assert.strictEqual(last.stage, 'reclaimed');
  assert.strictEqual(last.detail, `reclaimed: borrowed-tick orphan of ${instanceId}`);
});

test('task the lane is currently drafting (currentTaskId matches) is kept in place', () => {
  const pipelineDir = makePipeline();
  const instanceId = 'worker-p40';
  const taskId = 'task-active-1';
  const src = writeDraft(pipelineDir, instanceId, taskId);
  writeHeartbeat(pipelineDir, instanceId, { instanceId, pid: process.pid, currentTaskId: taskId });

  const result = reclaimBorrowedTickOrphan({ pipelineDir, instanceId, taskId });
  assert.deepStrictEqual(result, { reclaimed: 0 });
  assert.ok(fs.existsSync(src), 'file kept in drafting/');
  assert.strictEqual(fs.existsSync(path.join(pipelineDir, 'queue', 'pending', `${taskId}.json`)), false);
});

test('retired lane orphan is still reclaimed through the existing reclaimRetiredLaneDrafts path', () => {
  const pipelineDir = makePipeline();
  const retired = 'worker-reasoning';
  const taskId = 'task-retired-1';
  writeDraft(pipelineDir, retired, taskId);

  const out = reclaimRetiredLaneDrafts({ pipelineDir, laneIds: ['worker-3090', 'worker-p40'], alive: () => false });
  assert.strictEqual(out.reclaimed, 1);
  assert.deepStrictEqual(out.retired, [retired]);
  assert.ok(fs.existsSync(path.join(pipelineDir, 'queue', 'pending', `${taskId}.json`)));
});

test('CLI --borrowed prints {reclaimed: 1} for an eligible orphan and exits 0', () => {
  const pipelineDir = makePipeline();
  const instanceId = 'worker-3090';
  const taskId = 'task-cli-1';
  writeDraft(pipelineDir, instanceId, taskId);
  writeHeartbeat(pipelineDir, instanceId, { instanceId, pid: process.pid, currentTaskId: null });

  const r = spawnSync(process.execPath, [SCRIPT, '--borrowed', instanceId, taskId], {
    env: { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pipelineDir },
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout.trim()), { reclaimed: 1 });
});
