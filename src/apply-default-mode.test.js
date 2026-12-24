'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Default apply mode is 'dedicated'; 'in-place' is the opt-in (AGENT_MANAGER_APPLY_MODE=in-place).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveApplyMode, resolveApplyWorkdir, prepareApplyWorkdir } = require('./apply-workdir.js');

function sh(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-default-mode-'));
  const bare = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const live = path.join(root, 'live');
  const pipelineDir = path.join(root, 'pipeline');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'README.md'), 'hi\n');
  sh(seed, ['add', '.']);
  sh(seed, ['commit', '-q', '-m', 'init']);
  sh(seed, ['push', '-q', bare, 'main']);
  execFileSync('git', ['clone', '-q', bare, live]);
  fs.mkdirSync(pipelineDir);
  return { root, live, pipelineDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k];
  }
  try { return fn(); } finally {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

// What apply does: resolve the destination, prepare it when it is a separate clone, then make the work branch there.
function runApply(f) {
  const dest = resolveApplyWorkdir({ repoRoot: f.live, pipelineDir: f.pipelineDir, env: process.env });
  if (dest !== f.live) prepareApplyWorkdir({ repoRoot: f.live, workdir: dest });
  sh(dest, ['checkout', '-q', '-b', 'agent/work-1']);
  fs.writeFileSync(path.join(dest, 'applied.txt'), 'x\n');
  sh(dest, ['add', '-A']);
  sh(dest, ['commit', '-q', '-m', 'apply']);
  return dest;
}

const hasBranch = (cwd, b) => sh(cwd, ['branch', '--list', b]) !== '';

test('resolveApplyMode defaults to dedicated', () => {
  assert.equal(resolveApplyMode(undefined, {}), 'dedicated');
  assert.equal(resolveApplyMode(undefined, { AGENT_MANAGER_APPLY_MODE: '' }), 'dedicated');
  assert.equal(resolveApplyMode(undefined, { AGENT_MANAGER_APPLY_MODE: 'in-place' }), 'in-place');
  assert.equal(resolveApplyMode(undefined, { AGENT_MANAGER_APPLY_MODE: 'dedicated' }), 'dedicated');
  assert.equal(resolveApplyMode('in-place', {}), 'in-place');
  assert.throws(() => resolveApplyMode(undefined, { AGENT_MANAGER_APPLY_MODE: 'bogus' }), /is not one of/);
  withEnv({ AGENT_MANAGER_APPLY_MODE: undefined }, () => assert.equal(resolveApplyMode(), 'dedicated'));
});

test('default mode: apply leaves the live clone untouched and the work branch exists only in the dedicated copy', () => {
  const f = fixture();
  try {
    const branchBefore = sh(f.live, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const headBefore = sh(f.live, ['rev-parse', 'HEAD']);
    const dest = withEnv({ AGENT_MANAGER_APPLY_MODE: undefined, AGENT_MANAGER_APPLY_REPO_ROOT: undefined }, () => runApply(f));
    assert.equal(dest, path.join(f.pipelineDir, 'apply-workdir'));
    assert.equal(sh(f.live, ['rev-parse', '--abbrev-ref', 'HEAD']), branchBefore);
    assert.equal(sh(f.live, ['rev-parse', 'HEAD']), headBefore);
    assert.equal(sh(f.live, ['status', '--porcelain']), '');
    assert.equal(hasBranch(f.live, 'agent/work-1'), false);
    assert.equal(hasBranch(dest, 'agent/work-1'), true);
  } finally {
    f.cleanup();
  }
});

test('AGENT_MANAGER_APPLY_MODE=in-place: the work branch is created in the live clone', () => {
  const f = fixture();
  try {
    const dest = withEnv({ AGENT_MANAGER_APPLY_MODE: 'in-place', AGENT_MANAGER_APPLY_REPO_ROOT: undefined }, () => runApply(f));
    assert.equal(dest, f.live);
    assert.equal(hasBranch(f.live, 'agent/work-1'), true);
    assert.equal(fs.existsSync(path.join(f.pipelineDir, 'apply-workdir')), false);
  } finally {
    f.cleanup();
  }
});
