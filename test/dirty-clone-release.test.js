const { test } = require('node:test');
const assert = require('node:assert');
const { sweepDirtyCloneBlocks } = require('../src/dirty-clone-release.js');
const { DIRTY_CLONE_ERROR_PREFIX } = require('../src/git-runner.js');

const DIRTY = `${DIRTY_CLONE_ERROR_PREFIX} (uncommitted tracked changes: a.js)`;
const REPO = '/tmp/fake-repo-1';
const REPO2 = '/tmp/fake-repo-2';

function rec(id, repo, reason) {
  return { id, repoRoot: repo, status: 'blocked', blockedReason: reason, blockedStage: 'apply', blockedLabel: 'x', blockedLabelQuotes: [], blockedAt: 't0', retryCount: 2, requeueCount: 1 };
}

function deps(records, held = []) {
  const saved = [];
  return {
    saved,
    listRepos: () => [...new Set(records.map((r) => r.repoRoot))],
    isHeld: (repo) => held.includes(repo),
    listBlocked: () => records.filter((r) => r.status === 'blocked'),
    saveRecord: (r) => saved.push(r.id),
  };
}

test('dirty-clone blocks on a clean repo are released', () => {
  const records = [rec('A', REPO, DIRTY)];
  const d = deps(records);
  const out = sweepDirtyCloneBlocks(d);
  assert.deepEqual(out.released, ['A']);
  assert.equal(records[0].status, 'approved');
  assert.equal(records[0].blockedReason, undefined);
  assert.deepEqual(d.saved, ['A']);
});

test('blocks with other reasons are left alone', () => {
  const records = [rec('B', REPO, 'merge conflict in x.js')];
  const out = sweepDirtyCloneBlocks(deps(records));
  assert.deepEqual(out.released, []);
  assert.equal(records[0].status, 'blocked');
  assert.equal(records[0].blockedReason, 'merge conflict in x.js');
});

test('retry and requeue counts are unchanged', () => {
  const records = [rec('A', REPO, DIRTY)];
  sweepDirtyCloneBlocks(deps(records));
  assert.equal(records[0].retryCount, 2);
  assert.equal(records[0].requeueCount, 1);
});

test('a repo that is still dirty (held) is not released', () => {
  const records = [rec('A', REPO, DIRTY)];
  const out = sweepDirtyCloneBlocks(deps(records, [REPO]));
  assert.deepEqual(out.released, []);
  assert.deepEqual(out.heldRepos, [REPO]);
  assert.equal(records[0].status, 'blocked');
});

test('running the sweep twice gives the same result as running it once', () => {
  const records = [rec('A', REPO, DIRTY), rec('B', REPO2, DIRTY)];
  const d = deps(records);
  const first = sweepDirtyCloneBlocks(d);
  const second = sweepDirtyCloneBlocks(d);
  assert.deepEqual(first.released.sort(), ['A', 'B']);
  assert.deepEqual(second.released, []);
  assert.equal(records.filter((r) => r.status === 'approved').length, 2);
});
