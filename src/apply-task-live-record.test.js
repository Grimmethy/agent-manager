'use strict';

// Tests for the live-record verdict source in applyTask (apply-task.js): the verdict gate reads
// the approved record for the task id when one exists, otherwise the given record, and a
// liveRecordFor throw is logged and falls back to the given record.
//
// Uses real temp folders for the queue and a fake git runner. The blocked-verdict return happens
// before any git work, so no real repo is touched.
//
// Run: node --test src/apply-task-live-record.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-task-live-record-'));
// apply-task.js reads AGENT_MANAGER_REPO_ROOT at load time; point it at the throwaway root.
process.env.AGENT_MANAGER_REPO_ROOT = ROOT;

const { applyTask } = require('./apply-task.js');
const { createFakeGitRunner } = require('./git-runner.js');

let seq = 0;
function freshPipeline() {
  seq += 1;
  const dir = path.join(ROOT, `pipeline-${seq}`);
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  return dir;
}

// Writes a live record into queue/<folder>/<id>.json with a single verdict history entry.
function writeLiveRecord(pipelineDir, folder, id, stage) {
  const dir = path.join(pipelineDir, 'queue', folder);
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    id,
    domain: 'adhoc',
    source: 'adhoc',
    history: [{ stage, at: new Date().toISOString(), detail: `${folder} ${stage}` }],
  };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record));
}

// The given (in-memory) task record, carrying its own verdict history entry.
function givenTask(id, stage) {
  return {
    id,
    domain: 'adhoc',
    source: 'adhoc',
    title: 'live record verdict test',
    history: [{ stage, at: new Date().toISOString(), detail: `given ${stage}` }],
  };
}

function runApply(task, pipelineDir) {
  return applyTask(task, { repoRoot: ROOT, pipelineDir, gitRunner: createFakeGitRunner() });
}

test('verdict is read from the approved record when liveRecordFor returns approved', () => {
  const pipelineDir = freshPipeline();
  // Given record says approved; the approved live record says blocked. The approved record wins.
  writeLiveRecord(pipelineDir, 'approved', 'lr-approved-1', 'blocked');
  const result = runApply(givenTask('lr-approved-1', 'approved'), pipelineDir);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /approved blocked/);
});

test('verdict falls back to the given record when the live record is in review', () => {
  const pipelineDir = freshPipeline();
  // Review record says approved, but only an approved live record counts as the source.
  writeLiveRecord(pipelineDir, 'review', 'lr-review-1', 'approved');
  const result = runApply(givenTask('lr-review-1', 'blocked'), pipelineDir);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /given blocked/);
});

test('verdict falls back to the given record when there is no live record', () => {
  const pipelineDir = freshPipeline();
  const result = runApply(givenTask('lr-none-1', 'blocked'), pipelineDir);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /given blocked/);
});

test('a liveRecordFor throw is logged and the given record is used', () => {
  const pipelineDir = freshPipeline();
  // A file where queue/approved should be makes liveRecordFor's readdir throw (ENOTDIR).
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'approved'), 'not a directory');
  const warnings = [];
  const savedWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  let result;
  try {
    result = runApply(givenTask('lr-throw-1', 'blocked'), pipelineDir);
  } finally {
    console.warn = savedWarn;
  }
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /given blocked/);
  assert.ok(
    warnings.some((w) => w.includes('live record lookup failed') && w.includes('lr-throw-1')),
    `expected a logged lookup failure, got: ${JSON.stringify(warnings)}`,
  );
});

test('live approved record saying approved overrides a blocked given record: task is NOT blocked', () => {
  const pipelineDir = freshPipeline();
  // The approved live record says approved; the given task says blocked.
  // The live record wins: verdict is approved, so the blocked gate does NOT fire.
  writeLiveRecord(pipelineDir, 'approved', 'lr-live-approved-1', 'approved');
  const result = runApply(givenTask('lr-live-approved-1', 'blocked'), pipelineDir);
  // The verdict gate must not have returned blocked -- the result is either a success
  // (succeeded:true) or a different failure (e.g. no artifact). The key assertion is
  // that result.status is NOT 'blocked' with a review-block reason.
  assert.notEqual(result.status, 'blocked', 'expected the verdict gate to let this pass when the approved live record says approved');
  assert.ok(
    !(result.reason && result.reason.includes('review blocked this draft')),
    `expected no review-block reason, got: ${result.reason}`,
  );
});

test('live approved record saying blocked overrides an approved given record: task IS blocked', () => {
  const pipelineDir = freshPipeline();
  // The approved live record says blocked; the given task says approved.
  // The live record wins: verdict is blocked, so the blocked gate fires.
  writeLiveRecord(pipelineDir, 'approved', 'lr-live-blocked-1', 'blocked');
  const result = runApply(givenTask('lr-live-blocked-1', 'approved'), pipelineDir);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /approved blocked/);
});

test('no review verdict in either record: task is NOT blocked', () => {
  const pipelineDir = freshPipeline();
  // The approved live record has only 'applied' in history (no approved/blocked verdict).
  // newestReviewVerdict returns null, so the blocked gate does NOT fire.
  const dir = path.join(pipelineDir, 'queue', 'approved');
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    id: 'lr-no-verdict-1',
    domain: 'adhoc',
    source: 'adhoc',
    history: [{ stage: 'applied', at: new Date().toISOString(), detail: 'already applied' }],
  };
  fs.writeFileSync(path.join(dir, 'lr-no-verdict-1.json'), JSON.stringify(record));
  const result = runApply(givenTask('lr-no-verdict-1', 'applied'), pipelineDir);
  assert.notEqual(result.status, 'blocked', 'expected the verdict gate to let this pass when there is no review verdict');
  assert.ok(
    !(result.reason && result.reason.includes('review blocked this draft')),
    `expected no review-block reason, got: ${result.reason}`,
  );
});
