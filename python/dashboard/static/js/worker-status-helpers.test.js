'use strict';

// worker-status-helpers.js: the labels a Workers card shows when its worker is stale or has gone while still holding a task.
// Run: node --test python/dashboard/static/js/worker-status-helpers.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { workerStaleLabel, strandedClaimLabel, statusLabel } = require('./worker-status-helpers.js');

test('workerStaleLabel: a stale worker during a GPU session says it is yielding; any other stale worker says STALE', () => {
  assert.equal(workerStaleLabel({ stale: true, gpuSessionActive: true }), 'yielding: GPU session');
  assert.equal(workerStaleLabel({ stale: true, gpuSessionActive: false }), 'STALE');
  assert.equal(workerStaleLabel({ stale: true }), 'STALE');
  assert.equal(workerStaleLabel({ stale: true, gpuSessionActive: undefined }), 'STALE');
});

test('workerStaleLabel: a worker that is not stale never claims to be yielding', () => {
  assert.equal(workerStaleLabel({ stale: false, gpuSessionActive: true }), 'STALE');
});

test('strandedClaimLabel: only a stale worker that still holds a task is flagged', () => {
  assert.equal(strandedClaimLabel({ stale: true, currentTaskId: 'T1', processAlive: false }), 'worker gone: claim not released');
  assert.equal(strandedClaimLabel({ stale: true, currentTaskId: 'T1', processAlive: true }), null);
  assert.equal(strandedClaimLabel({ stale: true, currentTaskId: 'T1', processAlive: null }), null);
  assert.equal(strandedClaimLabel({ stale: true, currentTaskId: 'T1' }), null);
  assert.equal(strandedClaimLabel({ stale: true, currentTaskId: null }), null);
  assert.equal(strandedClaimLabel({ stale: true, currentTaskId: '' }), null);
  assert.equal(strandedClaimLabel({ stale: false, currentTaskId: 'T1' }), null);
  assert.equal(strandedClaimLabel({ stale: false }), null);
});

test('the existing status labels are unchanged', () => {
  assert.equal(statusLabel('paused', 'gpu-session'), 'paused: GPU session');
  assert.equal(statusLabel('paused', 'ram'), 'paused: memory pressure');
  assert.equal(statusLabel('paused'), 'paused: GPU session');
  assert.equal(statusLabel('paused', 'something-else'), 'paused');
  assert.equal(statusLabel('working', 'ram'), 'working');
  assert.equal(statusLabel('warming'), 'resuming: model warming');
  assert.equal(statusLabel('working'), 'working');
});
