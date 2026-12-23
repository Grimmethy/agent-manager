'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listDirtyHolds } = require('../src/lib/dirty-hold-card.js');

function mkRepo(root, name) {
  const repo = path.join(root, name);
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  return repo;
}

function holdPath(repo) {
  return path.join(repo, '.git', 'agent-manager-repo-apply-hold.json');
}

function withFixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dirty-hold-card-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('listDirtyHolds returns only unattributable-dirt holds, with writer from lastWriter', () => {
  withFixture((dir) => {
    const a = mkRepo(dir, 'a');
    const b = mkRepo(dir, 'b');
    const c = mkRepo(dir, 'c');
    const e = mkRepo(dir, 'e');
    fs.writeFileSync(holdPath(a), JSON.stringify({ reason: 'unattributable-dirt', files: ['x.js'], at: '2026-01-01T00:00:00.000Z', lastWriter: null }));
    fs.writeFileSync(holdPath(b), JSON.stringify({ reason: 'some-other-reason', files: ['y.js'], at: '2026-01-02T00:00:00.000Z', lastWriter: null }));
    // c has no hold file at all.
    fs.writeFileSync(holdPath(e), JSON.stringify({ reason: 'unattributable-dirt', files: ['z.js'], at: '2026-01-03T00:00:00.000Z', lastWriter: 'sess-1' }));
    const registryPath = path.join(dir, 'projects.json');
    fs.writeFileSync(registryPath, JSON.stringify([
      { label: 'a', repoRoot: a },
      { label: 'b', repoRoot: b },
      { label: 'c', repoRoot: c },
      { label: 'e', repoRoot: e },
    ]));

    const out = listDirtyHolds({ registryPath, activeRepoRoot: dir });
    assert.deepEqual(out, [
      { repo: a, files: ['x.js'], writer: null, at: '2026-01-01T00:00:00.000Z' },
      { repo: e, files: ['z.js'], writer: 'sess-1', at: '2026-01-03T00:00:00.000Z' },
    ]);
    for (const entry of out) {
      assert.deepEqual(Object.keys(entry).sort(), ['at', 'files', 'repo', 'writer']);
    }
  });
});

test('listDirtyHolds returns a corrupt-JSON hold as { repo, error } and keeps other matches', () => {
  withFixture((dir) => {
    const bad = mkRepo(dir, 'bad');
    const good = mkRepo(dir, 'good');
    fs.writeFileSync(holdPath(bad), '{not valid json');
    fs.writeFileSync(holdPath(good), JSON.stringify({ reason: 'unattributable-dirt', files: ['g.js'], at: '2026-01-04T00:00:00.000Z', lastWriter: null }));
    const registryPath = path.join(dir, 'projects.json');
    fs.writeFileSync(registryPath, JSON.stringify([
      { label: 'bad', repoRoot: bad },
      { label: 'good', repoRoot: good },
    ]));

    const out = listDirtyHolds({ registryPath, activeRepoRoot: dir });
    assert.equal(out.length, 2);
    assert.equal(out[0].repo, bad);
    assert.deepEqual(Object.keys(out[0]).sort(), ['error', 'repo']);
    assert.equal(typeof out[0].error, 'string');
    assert.ok(out[0].error.length > 0);
    assert.deepEqual(out[1], { repo: good, files: ['g.js'], writer: null, at: '2026-01-04T00:00:00.000Z' });
  });
});

const { execFileSync } = require('child_process');
const { setRepoApplyHold, getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
const { stashDirtyFiles, commitDirtyFiles, requeueBlocked, STASH_LABEL } = require('../src/lib/dirty-hold-actions.js');
const { DIRTY_CLONE_ERROR_PREFIX } = require('../src/git-runner.js');

function git(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

function mkGitRepo(dir, name) {
  const repo = path.join(dir, name);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'dirty\n');
  setRepoApplyHold(repo, { reason: 'unattributable-dirt', files: ['a.txt'], at: '2026-02-01T00:00:00.000Z', lastWriter: 'sess-9' });
  return repo;
}

test('listDirtyHolds returns files, writer and time for a real dirtied repo', () => {
  withFixture((dir) => {
    const repo = mkGitRepo(dir, 'r');
    const registryPath = path.join(dir, 'projects.json');
    fs.writeFileSync(registryPath, JSON.stringify([{ label: 'r', repoRoot: repo }]));
    assert.deepEqual(listDirtyHolds({ registryPath, activeRepoRoot: dir }), [
      { repo, files: ['a.txt'], writer: 'sess-9', at: '2026-02-01T00:00:00.000Z' },
    ]);
  });
});

test('stashDirtyFiles removes dirtied content, labels the stash and clears the hold', () => {
  withFixture((dir) => {
    const repo = mkGitRepo(dir, 'r');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
    stashDirtyFiles(repo);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
    assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false);
    assert.equal(git(repo, 'status', '--porcelain').trim(), '');
    assert.ok(git(repo, 'stash', 'list').includes(STASH_LABEL));
    assert.equal(getRepoApplyHold(repo), null);
  });
});

test('stashDirtyFiles keeps the hold when git fails', () => {
  withFixture((dir) => {
    const repo = mkGitRepo(dir, 'r');
    fs.writeFileSync(path.join(repo, '.git', 'index.lock'), '');
    assert.throws(() => stashDirtyFiles(repo));
    assert.notEqual(getRepoApplyHold(repo), null);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'dirty\n');
  });
});

test('commitDirtyFiles leaves a clean tree and clears the hold', () => {
  withFixture((dir) => {
    const repo = mkGitRepo(dir, 'r');
    const out = commitDirtyFiles(repo);
    assert.equal(out.committed, true);
    assert.equal(git(repo, 'status', '--porcelain').trim(), '');
    assert.equal(getRepoApplyHold(repo), null);
    assert.ok(git(repo, 'log', '-1', '--format=%s').includes('(FF-7)'));
  });
});

test('commitDirtyFiles rejects paths outside the repo and keeps the hold', () => {
  withFixture((dir) => {
    const repo = path.join(dir, 'r');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    setRepoApplyHold(repo, { reason: 'unattributable-dirt', files: ['../evil'] });
    assert.throws(() => commitDirtyFiles(repo), /outside the repo/);
    assert.notEqual(getRepoApplyHold(repo), null);
  });
});

test('requeueBlocked only changes records whose error starts with DIRTY_CLONE_ERROR_PREFIX', () => {
  const repo = '/tmp/fake-requeue-repo';
  const records = [
    { id: 'A', repoRoot: repo, status: 'blocked', blockedReason: `${DIRTY_CLONE_ERROR_PREFIX} (x)`, blockedStage: 'apply' },
    { id: 'B', repoRoot: repo, status: 'blocked', blockedReason: 'merge conflict', blockedStage: 'apply' },
  ];
  const saved = [];
  const out = requeueBlocked(repo, { listBlocked: () => records, saveRecord: (r) => saved.push(r.id) });
  assert.deepEqual(out.released, ['A']);
  assert.deepEqual(saved, ['A']);
  assert.equal(records[0].status, 'approved');
  assert.equal(records[1].status, 'blocked');
  assert.equal(records[1].blockedReason, 'merge conflict');
});
