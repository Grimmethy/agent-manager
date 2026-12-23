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
