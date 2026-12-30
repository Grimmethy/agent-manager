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
