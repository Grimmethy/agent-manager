'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { setRepoApplyHold, getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
const { DIRTY_CLONE_ERROR_PREFIX } = require('../src/git-runner.js');
const {
  listDirtyRepos, stashDirtyRepo, commitDirtyRepo, requeueBlockedDirtyRepo,
} = require('../src/dirty-repo-actions.js');

function git(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function dirtyRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dirty-repo-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
  setRepoApplyHold(repo, { reason: 'runtime-data-dirt', files: ['a.txt', 'new.txt'], lastWriter: { 'a.txt': 'worker-7' } });
  return repo;
}

test('a held repo is listed with files and last writer; clean repos are skipped', () => {
  const repo = dirtyRepo();
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-repo-'));
  git(clean, 'init', '-q');
  const list = listDirtyRepos([repo, clean]);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].repoId, repo);
  assert.deepStrictEqual(list[0].files, ['a.txt', 'new.txt']);
  assert.strictEqual(list[0].lastWriter, 'worker-7');
  assert.ok(list[0].at);
});

test('stash leaves a labelled stash, a clean tree and no hold', () => {
  const repo = dirtyRepo();
  const res = stashDirtyRepo(repo);
  assert.strictEqual(res.ok, true);
  assert.ok(git(repo, 'stash', 'list').includes(res.label));
  assert.strictEqual(git(repo, 'status', '--porcelain').trim(), '');
  assert.strictEqual(getRepoApplyHold(repo), null);
});

test('commit creates a labelled commit and clears the hold', () => {
  const repo = dirtyRepo();
  const res = commitDirtyRepo(repo);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(git(repo, 'log', '-1', '--format=%s').trim(), res.label);
  assert.strictEqual(getRepoApplyHold(repo), null);
});

test('a failing git action keeps the hold', () => {
  const repo = dirtyRepo();
  const failing = () => { throw new Error('boom'); };
  assert.strictEqual(stashDirtyRepo(repo, { git: failing }).ok, false);
  assert.strictEqual(commitDirtyRepo(repo, { git: failing }).ok, false);
  assert.ok(getRepoApplyHold(repo));
});

test('requeue moves only dirty-clone blocked records of that repo', () => {
  const records = [
    { id: 'a', repoRoot: '/r', status: 'blocked', blockedReason: `${DIRTY_CLONE_ERROR_PREFIX}: x` },
    { id: 'b', repoRoot: '/r', status: 'blocked', blockedReason: 'tests failed' },
    { id: 'c', repoRoot: '/other', status: 'blocked', blockedReason: `${DIRTY_CLONE_ERROR_PREFIX}: y` },
  ];
  const saved = [];
  const res = requeueBlockedDirtyRepo('/r', { listBlocked: () => records, saveRecord: (r) => saved.push(r.id) });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.moved, 1);
  assert.deepStrictEqual(saved, ['a']);
  assert.strictEqual(records[1].status, 'blocked');
  assert.strictEqual(records[2].status, 'blocked');
});
