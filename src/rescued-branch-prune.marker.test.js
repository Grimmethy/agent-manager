'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pruneRescuedBranches, markPruneNeeded, markerPath } = require('./rescued-branch-prune.js');

function fakeGit(log, { failOn = null } = {}) {
  return (args) => {
    log.push(args);
    if (failOn && args[0] === failOn) throw new Error('boom');
    if (args[0] === 'for-each-ref') return 'refs/remotes/origin/agent/triage-queue-rescued-x\n';
    return '';
  };
}

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rescued-marker-')); }

const ON = { AGENT_MANAGER_RESCUED_BRANCH_PRUNE: 'on' };

test('no marker: returns early with zero git calls', () => {
  const dir = tmpDir();
  const log = [];
  const r = pruneRescuedBranches({ pipelineDir: dir, git: fakeGit(log), env: ON, recordBranchRemoval: () => true });
  assert.equal(r.ran, false);
  assert.equal(log.length, 0);
});

test('markPruneNeeded writes the marker at markerPath', () => {
  const dir = path.join(tmpDir(), 'nested');
  markPruneNeeded(dir);
  assert.equal(markerPath(dir), path.join(dir, '.rescued-branch-prune.pending'));
  assert.ok(fs.existsSync(markerPath(dir)));
});

test('marker present: prune runs through injected git and the marker is removed', () => {
  const dir = tmpDir();
  markPruneNeeded(dir);
  const log = [];
  const ledger = [];
  const r = pruneRescuedBranches({ pipelineDir: dir, git: fakeGit(log), env: ON, recordBranchRemoval: (d, e) => { ledger.push(e); return true; } });
  assert.equal(r.ran, true);
  assert.ok(log.some((a) => a[0] === 'push' && a[1] === 'origin' && a[2] === '--delete'));
  assert.equal(ledger.length, 1);
  assert.equal(r.markerRemoved, true);
  assert.ok(!fs.existsSync(markerPath(dir)));
});

test('git error: marker is kept', () => {
  const dir = tmpDir();
  markPruneNeeded(dir);
  const r = pruneRescuedBranches({ pipelineDir: dir, git: fakeGit([], { failOn: 'for-each-ref' }), env: ON, recordBranchRemoval: () => true });
  assert.equal(r.markerRemoved, false);
  assert.ok(fs.existsSync(markerPath(dir)));
});

test('mode off: marker is kept and git is never called', () => {
  const dir = tmpDir();
  markPruneNeeded(dir);
  const log = [];
  const r = pruneRescuedBranches({ pipelineDir: dir, git: fakeGit(log), env: {}, recordBranchRemoval: () => true });
  assert.equal(log.length, 0);
  assert.equal(r.markerRemoved, false);
  assert.ok(fs.existsSync(markerPath(dir)));
});
