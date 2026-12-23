'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setRepoApplyHold, getRepoApplyHold, clearRepoApplyHold } = require('./repo-apply-hold.js');

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-apply-hold-test-'));
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

test('writer round-trips through setRepoApplyHold / getRepoApplyHold', () => {
  const repo = tempRepo();
  try {
    setRepoApplyHold(repo, { reason: 'unattributable-dirt', files: ['a.json'], writer: 'task:HUB0001' });
    const got = getRepoApplyHold(repo);
    assert.equal(got.writer, 'task:HUB0001');
    assert.equal(got.reason, 'unattributable-dirt');
  } finally {
    clearRepoApplyHold(repo);
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a second write leaves the existing record writer unchanged', () => {
  const repo = tempRepo();
  try {
    setRepoApplyHold(repo, { reason: 'unattributable-dirt', files: [], writer: 'task:FIRST' });
    setRepoApplyHold(repo, { reason: 'no-origin-remote', files: [], writer: 'task:SECOND' });
    assert.equal(getRepoApplyHold(repo).writer, 'task:FIRST');
  } finally {
    clearRepoApplyHold(repo);
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a missing writer is stored as null, not undefined', () => {
  const repo = tempRepo();
  try {
    setRepoApplyHold(repo, { reason: 'x', files: [] });
    assert.equal(getRepoApplyHold(repo).writer, null);
  } finally {
    clearRepoApplyHold(repo);
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
