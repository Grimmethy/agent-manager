'use strict';

// Grounding regression tests (adhoc pipeline drafts). Each test sets HOME and every state path to a temp dir and builds a temp git repo
// with a bare origin. No test calls a model or a host service.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const STATE_KEYS = ['HOME', 'AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR'];

function withSandbox(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-test-'));
  const prev = Object.fromEntries(STATE_KEYS.map((k) => [k, process.env[k]]));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.AGENT_MANAGER_PIPELINE_DIR = path.join(root, 'pipeline');
  process.env.AGENT_MANAGER_REPO_ROOT = path.join(root, 'clone');
  try {
    return fn(root);
  } finally {
    for (const k of STATE_KEYS) {
      if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Bare origin + clone on branch main. Returns the clone path.
function makeOriginAndClone(root) {
  const origin = path.join(root, 'origin.git');
  const clone = path.join(root, 'clone');
  g(['init', '-q', '--bare', '-b', 'main', origin], root);
  g(['clone', '-q', origin, clone], root);
  g(['config', 'user.email', 'test@example.invalid'], clone);
  g(['config', 'user.name', 'test'], clone);
  g(['checkout', '-q', '-b', 'main'], clone);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'original\n');
  g(['add', '-A'], clone);
  g(['commit', '-qm', 'commit one'], clone);
  return clone;
}

const MODIFY_ABSENT = [
  'diff --git a/missing/cletus_profiles.py b/missing/cletus_profiles.py',
  '--- a/missing/cletus_profiles.py',
  '+++ b/missing/cletus_profiles.py',
  '@@ -1 +1 @@',
  '-x',
  '+y',
  '',
].join('\n');

const NEW_FILE = [
  'diff --git a/new/created.txt b/new/created.txt',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/new/created.txt',
  '@@ -0,0 +1 @@',
  '+hello',
  '',
].join('\n');

const { precheckPatch } = require('../src/lib/verification-patch-precheck.js');

test('grounding-missing-path: a modify diff for a path absent from the base names that path', () => {
  withSandbox((root) => {
    const clone = makeOriginAndClone(root);
    const base = g(['rev-parse', 'HEAD'], clone).trim();
    const out = precheckPatch({ diff: MODIFY_ABSENT, worktree: clone, baseRef: base });
    assert.equal(out.kind, 'grounding-missing-path');
    assert.equal(out.path, 'missing/cletus_profiles.py');
    assert.match(out.detail, /missing\/cletus_profiles\.py/);
  });
});

test('a /dev/null new-file diff passes the precheck', () => {
  withSandbox((root) => {
    const clone = makeOriginAndClone(root);
    const base = g(['rev-parse', 'HEAD'], clone).trim();
    const out = precheckPatch({ diff: NEW_FILE, worktree: clone, baseRef: base });
    assert.equal(out.kind, 'ok', out.detail);
  });
});

test('the worktree tracked files equal git ls-tree -r --name-only at the grounding SHA', () => {
  withSandbox((root) => {
    const clone = makeOriginAndClone(root);
    const groundingSha = g(['rev-parse', 'HEAD'], clone).trim();
    // A later commit on main adds a file the grounding SHA does not have.
    fs.writeFileSync(path.join(clone, 'b.txt'), 'later\n');
    g(['add', '-A'], clone);
    g(['commit', '-qm', 'commit two'], clone);
    g(['push', '-q', 'origin', 'main'], clone);

    const { prepareAdhocWorktree } = require('../src/agentic-draft-common.js');
    const worktreeDir = path.join(root, 'wt-grounding');
    const branchName = 'throwaway/grounding-ls-files';
    const prep = prepareAdhocWorktree(clone, 'main', worktreeDir, branchName, [], groundingSha);
    assert.equal(prep.ok, true, `prepare failed: ${prep.reason}`);

    const sorted = (s) => s.split('\n').filter(Boolean).sort().join('\n');
    const lsFiles = sorted(g(['ls-files'], worktreeDir));
    const lsTree = sorted(g(['ls-tree', '-r', '--name-only', groundingSha], clone));
    assert.equal(lsFiles, lsTree);
    assert.ok(!lsFiles.split('\n').includes('b.txt'), 'b.txt is absent at the grounding SHA');
  });
});

test('a non-commit grounding SHA fails with a grounding error', () => {
  withSandbox((root) => {
    const clone = makeOriginAndClone(root);
    g(['push', '-q', 'origin', 'main'], clone);
    const { prepareAdhocWorktree } = require('../src/agentic-draft-common.js');
    const worktreeDir = path.join(root, 'wt-bad-grounding');
    const branchName = 'throwaway/bad-grounding';
    const prep = prepareAdhocWorktree(clone, 'main', worktreeDir, branchName, [], 'not-a-real-commit');
    assert.equal(prep.ok, false);
    assert.match(prep.reason, /grounding error/);
    assert.match(prep.reason, /not a commit/);
  });
});

test('a provided grounding SHA yields no baseNote while an absent one yields base unverified', () => {
  withSandbox((root) => {
    const clone = makeOriginAndClone(root);
    g(['push', '-q', 'origin', 'main'], clone);
    const groundingSha = g(['rev-parse', 'HEAD'], clone).trim();
    const { prepareAdhocWorktree } = require('../src/agentic-draft-common.js');
    const worktreeDir = path.join(root, 'wt-basenote');
    const branchName = 'throwaway/basenote';
    const withSha = prepareAdhocWorktree(clone, 'main', path.join(worktreeDir, 'with'), branchName + '-with', [], groundingSha);
    assert.equal(withSha.ok, true, `prepare with SHA failed: ${withSha.reason}`);
    assert.equal(withSha.baseNote, null, 'baseNote should be null when grounding SHA is provided');
    const withoutSha = prepareAdhocWorktree(clone, 'main', path.join(worktreeDir, 'without'), branchName + '-without', [], undefined);
    assert.equal(withoutSha.ok, true, `prepare without SHA failed: ${withoutSha.reason}`);
    assert.equal(withoutSha.baseNote, 'base unverified', 'baseNote should be "base unverified" when no grounding SHA');
  });
});
