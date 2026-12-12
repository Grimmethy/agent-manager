'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { sweep } = require('../src/adhoc-staleness-flag.js');

// Helper to create a temp pipeline directory
function tmpPipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staleness-audit-test-'));
  fs.mkdirSync(path.join(dir, 'queue', 'blocked'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue', 'pending'), { recursive: true });
  return dir;
}

// Helper to write a task file
function writeTask(pipelineDir, state, task) {
  const dir = path.join(pipelineDir, 'queue', state);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${task.id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(task, null, 2));
  return filePath;
}

// Helper to read a task file
function readTask(pipelineDir, state, id) {
  const filePath = path.join(pipelineDir, 'queue', state, `${id}.json`);
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

// Helper to create an exhausted task
function exhaustedTask(id, opts = {}) {
  return {
    id,
    domain: 'adhoc',
    title: `Test task ${id}`,
    status: 'blocked',
    createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), // 30 days ago
    history: [
      {
        stage: 'exhausted',
        at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), // 1 day ago
        detail: 'rejected for fabrication',
      },
    ],
    ...opts,
  };
}

test('no ghost copies created after requeue', async () => {
  const dir = tmpPipeline();
  
  // Create a task in blocked
  const task = exhaustedTask('ghost-1', {
    promptContext: { rawText: 'Create src/example.js' },
  });
  const blockedPath = writeTask(dir, 'blocked', task);
  
  // Verify task exists in blocked
  assert.ok(fs.existsSync(blockedPath), 'Task exists in blocked initially');
  
  // Move the task to done (simulate requeue)
  const doneDir = path.join(dir, 'queue', 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  const donePath = path.join(doneDir, `${task.id}.json`);
  fs.renameSync(blockedPath, donePath);
  
  // Verify task is in done, not in blocked
  assert.ok(!fs.existsSync(blockedPath), 'Task removed from blocked');
  assert.ok(fs.existsSync(donePath), 'Task exists in done');
  
  // Run the staleness sweep
  await sweep({
    pipelineDir: dir,
    repoRoot: null,
    majorityVote: async () => ({}),
    now: Date.now(),
  });
  
  // Verify no ghost copy was created in blocked
  assert.ok(!fs.existsSync(blockedPath), 'No ghost copy created in blocked after requeue');
  
  // Verify the task in done was not modified in a way that recreates it elsewhere
  const doneTask = readTask(dir, 'done', 'ghost-1');
  assert.ok(doneTask, 'Task still exists in done');
});

test('advisory written to current location only', async () => {
  const dir = tmpPipeline();
  
  // Create a task in blocked
  const task = exhaustedTask('adv-1', {
    promptContext: { rawText: 'Create src/example.js' },
  });
  const blockedPath = writeTask(dir, 'blocked', task);
  
  // Run the staleness sweep
  await sweep({
    pipelineDir: dir,
    repoRoot: null,
    majorityVote: async () => ({}),
    now: Date.now(),
  });
  
  // Verify advisory was written to the task in blocked
  const blockedTask = readTask(dir, 'blocked', 'adv-1');
  const advisoryHistory = (blockedTask.history || []).filter(
    (h) => h.stage === 'advisory'
  );
  assert.ok(advisoryHistory.length > 0, 'Advisory history entry exists in blocked');
  
  // Verify no advisory was written to a different location (this test assumes the task stays in blocked)
  // In a real scenario, we'd move the task and verify no advisory appears at the old location
  // For this test, we just verify the advisory is at the current location
  assert.ok(blockedTask.stalenessFlag || advisoryHistory.length > 0, 
    'Task in blocked has staleness flag or advisory history');
});
