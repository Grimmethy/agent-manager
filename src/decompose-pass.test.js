'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for the "one-piece" decompose optimization: when decompose yields exactly
// one sub-task, skip hub creation and proceed to implement with the sub-task's sharper text.
// Run: node --test src/decompose-pass.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

// Import the function under test
const { applyAdhocDiff } = require('./apply-adhoc-diff.js');

test('applyAdhocDiff with one sub-task does NOT create a hub', () => {
  // Create a temporary pipeline directory
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'decompose-one-piece-test-'));
  
  // Create a task with exactly one sub-task proposal
  const task = {
    id: 'test-decompose-one-piece',
    adhocResolution: 'decompose',
    subTaskProposals: [
      {
        title: 'Add review-queue candidates to pickClaimableTasks behind AGENT_MANAGER_LANE_DOES_REVIEW',
        rawText: 'Add review-queue candidates to pickClaimableTasks behind AGENT_MANAGER_LANE_DOES_REVIEW',
      },
    ],
  };
  
  // Call applyAdhocDiff
  const result = applyAdhocDiff({ task, pipelineDir });
  
  // Verify that no hub was created
  assert.equal(result.onePiece, true, 'should return onePiece:true for a single sub-task');
  assert.equal(result.skipped, true, 'should be skipped (no hub created)');
  assert.match(result.reason, /Decompose yielded one piece/);
  
  // Verify that the task's implementResponse was updated with the sub-task's text
  assert.equal(task.adhocResolution, 'implemented', 'task should be marked as implemented');
  assert.equal(task.implementResponse, task.subTaskProposals[0].rawText, 'implementResponse should be the sub-task rawText');
  
  // Verify that no hub files were created
  const queueDir = path.join(pipelineDir, 'queue');
  const coordinatingDir = path.join(queueDir, 'coordinating');
  if (fs.existsSync(coordinatingDir)) {
    const coordinatingFiles = fs.readdirSync(coordinatingDir);
    assert.equal(coordinatingFiles.length, 0, 'no coordinating files should be created for one-piece');
  }
});

test('applyAdhocDiff with two sub-tasks DOES create a hub', () => {
  // Create a temporary pipeline directory
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'decompose-two-piece-test-'));
  
  // Create a task with two sub-task proposals
  const task = {
    id: 'test-decompose-two-piece',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      {
        title: 'Sub-task 1',
        rawText: 'Do the first thing',
      },
      {
        title: 'Sub-task 2',
        rawText: 'Do the second thing',
      },
    ],
  };
  
  // Call applyAdhocDiff
  const result = applyAdhocDiff({ task, pipelineDir });
  
  // Verify that a hub WAS created
  assert.equal(result.coordinating, true, 'should return coordinating:true for multiple sub-tasks');
  assert.equal(result.onePiece, undefined, 'should NOT have onePiece flag');
  assert.match(result.reason, /Decomposed into 2 sub-task/);
  
  // Verify that hub files were created
  const queueDir = path.join(pipelineDir, 'queue');
  const coordinatingDir = path.join(queueDir, 'coordinating');
  if (fs.existsSync(coordinatingDir)) {
    const coordinatingFiles = fs.readdirSync(coordinatingDir);
    assert.ok(coordinatingFiles.length > 0, 'coordinating files should be created for multiple sub-tasks');
  }
});

test('applyAdhocDiff with zero sub-tasks returns skipped', () => {
  // Create a temporary pipeline directory
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'decompose-zero-piece-test-'));
  
  // Create a task with no sub-task proposals
  const task = {
    id: 'test-decompose-zero-piece',
    adhocResolution: 'decompose',
    subTaskProposals: [],
  };
  
  // Call applyAdhocDiff
  const result = applyAdhocDiff({ task, pipelineDir });
  
  // Verify that it returns skipped
  assert.equal(result.skipped, true, 'should return skipped for zero sub-tasks');
  assert.match(result.reason, /no sub-task proposals survived/);
});
