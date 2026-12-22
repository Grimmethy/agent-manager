'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveApplyWorkdir, prepareApplyWorkdir } = require('./apply-workdir.js');

function sh(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

// origin.git (bare) <- owner (the checkout a human edits) ; pipeline dir lives outside the repo.
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-workdir-'));
  const bare = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const owner = path.join(root, 'owner');
  const pipelineDir = path.join(root, 'pipeline');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'README.md'), 'hi\n');
  sh(seed, ['add', '.']);
  sh(seed, ['commit', '-q', '-m', 'init']);
  sh(seed, ['push', '-q', bare, 'main']);
  execFileSync('git', ['clone', '-q', bare, owner]);
  fs.mkdirSync(pipelineDir);
  return { root, bare, owner, pipelineDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('explicit in-place resolves to repoRoot and creates nothing', () => {
  const f = fixture();
  try {
    assert.equal(resolveApplyWorkdir({ repoRoot: f.owner, pipelineDir: f.pipelineDir, mode: 'in-place', env: {} }), f.owner);
    assert.equal(fs.existsSync(path.join(f.pipelineDir, 'apply-workdir')), false);
  } finally {
    f.cleanup();
  }
});

test('dedicated: clone is created once and reused', () => {
  const f = fixture();
  try {
    const dir = resolveApplyWorkdir({ repoRoot: f.owner, pipelineDir: f.pipelineDir, mode: 'dedicated', env: {} });
    assert.equal(dir, path.join(f.pipelineDir, 'apply-workdir'));
    prepareApplyWorkdir({ repoRoot: f.owner, workdir: dir });
    assert.ok(fs.existsSync(path.join(dir, 'README.md')));
    fs.writeFileSync(path.join(dir, '.git', 'marker'), 'x');
    prepareApplyWorkdir({ repoRoot: f.owner, workdir: dir });
    assert.ok(fs.existsSync(path.join(dir, '.git', 'marker')), 'second prepare must reuse the clone, not re-create it');
  } finally {
    f.cleanup();
  }
});

test('dedicated apply leaves a deliberately dirty owner checkout untouched', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.owner, 'README.md'), 'owner edit\n');
    fs.writeFileSync(path.join(f.owner, 'notes.txt'), 'human work\n');
    const before = sh(f.owner, ['status', '--porcelain']);
    const dir = resolveApplyWorkdir({ repoRoot: f.owner, pipelineDir: f.pipelineDir, mode: 'dedicated', env: {} });
    prepareApplyWorkdir({ repoRoot: f.owner, workdir: dir });
    fs.writeFileSync(path.join(dir, 'applied.txt'), 'from apply\n');
    sh(dir, ['add', '-A']);
    sh(dir, ['commit', '-q', '-m', 'apply']);
    sh(dir, ['push', '-q', 'origin', 'HEAD:main']);
    assert.equal(sh(f.bare, ['log', '-1', '--format=%s', 'main']), 'apply');
    assert.equal(sh(f.owner, ['status', '--porcelain']), before);
    assert.equal(fs.readFileSync(path.join(f.owner, 'notes.txt'), 'utf8'), 'human work\n');
    assert.equal(fs.readFileSync(path.join(f.owner, 'README.md'), 'utf8'), 'owner edit\n');
  } finally {
    f.cleanup();
  }
});

test('explicit AGENT_MANAGER_APPLY_REPO_ROOT wins in both modes', () => {
  const f = fixture();
  try {
    const explicit = path.join(f.root, 'explicit-apply');
    for (const mode of ['in-place', 'dedicated']) {
      const env = { AGENT_MANAGER_APPLY_REPO_ROOT: explicit };
      assert.equal(resolveApplyWorkdir({ repoRoot: f.owner, pipelineDir: f.pipelineDir, mode, env }), explicit);
    }
    assert.equal(fs.existsSync(path.join(f.pipelineDir, 'apply-workdir')), false);
  } finally {
    f.cleanup();
  }
});

test('dedicated workdir inside repoRoot is refused', () => {
  const f = fixture();
  try {
    assert.throws(
      () => resolveApplyWorkdir({ repoRoot: f.owner, pipelineDir: f.owner, mode: 'dedicated', env: {} }),
      /inside repoRoot/,
    );
  } finally {
    f.cleanup();
  }
});

test('unknown mode throws instead of falling back silently', () => {
  assert.throws(
    () => resolveApplyWorkdir({ repoRoot: '/tmp/x', pipelineDir: '/tmp/y', mode: 'bogus', env: {} }),
    /is not one of/,
  );
});
