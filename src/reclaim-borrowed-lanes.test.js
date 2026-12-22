'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { reclaimBorrowedLaneOrphans } = require('./reclaim-orphaned-drafts.js');
const { sharedInstancesDir } = require('./instances-dir.js');

function setup() {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'borrowed-lanes-'));
  const draftDir = path.join(pipelineDir, 'queue', 'drafting', 'worker-3090');
  fs.mkdirSync(draftDir, { recursive: true });
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'pending'), { recursive: true });
  fs.mkdirSync(sharedInstancesDir(pipelineDir), { recursive: true });
  return { pipelineDir, draftDir, instDir: sharedInstancesDir(pipelineDir) };
}

function writeTask(dir, id, at) {
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, domain: 'feature', history: [{ stage: 'draft-started', at, detail: 'x' }],
  }));
}

test('live lane stale orphan in borrowed project moves to pending; drafting or recent files stay', () => {
  const { pipelineDir, draftDir, instDir } = setup();
  fs.writeFileSync(path.join(instDir, 'worker-3090.json'), JSON.stringify({ pid: process.pid, currentTaskId: 'busy-task' }));
  writeTask(draftDir, 'old-task', '2000-01-01T00:00:00.000Z');
  writeTask(draftDir, 'busy-task', '2000-01-01T00:00:00.000Z');
  writeTask(draftDir, 'fresh-task', new Date().toISOString());

  const r = reclaimBorrowedLaneOrphans({ pipelineDir, laneIds: ['worker-3090'] });

  assert.deepStrictEqual(r.ids, ['old-task']);
  assert.strictEqual(r.reclaimed, 1);
  const moved = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'pending', 'old-task.json'), 'utf8'));
  assert.ok(JSON.stringify(moved.history).includes('reclaimed: borrowed-tick orphan of worker-3090'));
  assert.ok(fs.existsSync(path.join(draftDir, 'busy-task.json')), 'file being drafted must stay');
  assert.ok(fs.existsSync(path.join(draftDir, 'fresh-task.json')), 'recent file must stay');
  assert.ok(!fs.existsSync(path.join(draftDir, 'old-task.json')));
});

test('lane whose daemon is not alive is left to the retired-lane sweep', () => {
  const { pipelineDir, draftDir, instDir } = setup();
  fs.writeFileSync(path.join(instDir, 'worker-3090.json'), JSON.stringify({ pid: 999999999, currentTaskId: null }));
  writeTask(draftDir, 'old-task', '2000-01-01T00:00:00.000Z');

  const r = reclaimBorrowedLaneOrphans({ pipelineDir, laneIds: ['worker-3090'] });

  assert.strictEqual(r.reclaimed, 0);
  assert.ok(fs.existsSync(path.join(draftDir, 'old-task.json')));
});
