'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for stacked-grounding.js's real-git behavior against a real throwaway repo + bare
// "origin" -- mirrors git-runner.test.js's own fixture pattern (makeRepoWithOrigin), since
// this module's whole point is proving the real ref exists/is fetchable before a caller
// trusts it, same class of "must be tested against real git, not just call-log mocks" as
// prepareStackedBranch.
//
// Run: node --test src/stacked-grounding.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { resolveGroundingRef, readFileAtRef, grepAtRef, resolveAtRef } = require('./stacked-grounding.js');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

// Real bare "origin" + a real clone, with a second branch carrying a file/content that
// only exists there (never merged to main) -- the exact shape of the live incident.
function makeStackedRepo() {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stacked-grounding-origin-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stacked-grounding-repo-'));
  git(['init', '--bare', '-b', 'main', bareDir]);
  git(['clone', bareDir, repoDir]);
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'main-only.txt'), 'on main\n');
  git(['add', 'main-only.txt'], repoDir);
  git(['commit', '-m', 'init'], repoDir);
  git(['push', 'origin', 'main'], repoDir);

  git(['checkout', '-b', 'agent/stacked-family'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'stacked-only.js'), 'const SECRET_MARKER = "grounded-value";\n');
  git(['add', 'stacked-only.js'], repoDir);
  git(['commit', '-m', 'stacked commit'], repoDir);
  git(['push', 'origin', 'agent/stacked-family'], repoDir);
  git(['checkout', 'main'], repoDir);

  return { bareDir, repoDir };
}

test('resolveGroundingRef returns null for a non-stacked task', () => {
  const { repoDir } = makeStackedRepo();
  assert.equal(resolveGroundingRef({ id: 't1' }, repoDir), null);
  assert.equal(resolveGroundingRef(null, repoDir), null);
});

test('resolveGroundingRef returns the branch name when it really exists on origin', () => {
  const { repoDir } = makeStackedRepo();
  const task = { id: 't1', stacked: { branch: 'agent/stacked-family', seq: 2, total: 3 } };
  assert.equal(resolveGroundingRef(task, repoDir), 'agent/stacked-family');
});

test('resolveGroundingRef returns null (falls back to main) when the stacked branch does not exist on origin yet', () => {
  const { repoDir } = makeStackedRepo();
  const task = { id: 't1', stacked: { branch: 'agent/never-pushed', seq: 1, total: 3 } };
  assert.equal(resolveGroundingRef(task, repoDir), null);
});

test('readFileAtRef reads a file that only exists on the stacked branch', () => {
  const { repoDir } = makeStackedRepo();
  const content = readFileAtRef(repoDir, 'agent/stacked-family', 'stacked-only.js');
  assert.match(content, /SECRET_MARKER/);
});

test('readFileAtRef returns null for a file absent at that ref (mirrors fs.readFileSync ENOENT -> null convention)', () => {
  const { repoDir } = makeStackedRepo();
  assert.equal(readFileAtRef(repoDir, 'main', 'stacked-only.js'), null);
});

test('grepAtRef finds a pattern that only exists on the stacked branch', () => {
  const { repoDir } = makeStackedRepo();
  const out = grepAtRef(repoDir, 'agent/stacked-family', 'grounded-value');
  assert.match(out, /stacked-only\.js/);
});

test('grepAtRef returns an empty string (not a throw) when the ref exists but nothing matches', () => {
  const { repoDir } = makeStackedRepo();
  assert.equal(grepAtRef(repoDir, 'main', 'this-string-does-not-exist-anywhere'), '');
});

// --- resolveAtRef (2026-09-20, PF HUB0005-01) -----------------------------------------------------------------------------------------------
// The plan-target guard called a stacked task's real target "missing" because only the chain branch has the file.
test('resolveAtRef: exact path, code-dir prefix, and unique basename all resolve at the ref; a file only on main does not exist there', () => {
  const { repoDir } = makeStackedRepo();
  git(['checkout', 'agent/stacked-family'], repoDir);
  fs.mkdirSync(path.join(repoDir, 'src', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'lib', 'tileGrid.ts'), 'export const x = 1;\n');
  fs.mkdirSync(path.join(repoDir, 'a'), { recursive: true }); fs.mkdirSync(path.join(repoDir, 'src', 'b'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'a', 'dup.ts'), '1'); fs.writeFileSync(path.join(repoDir, 'src', 'b', 'dup.ts'), '2');
  git(['add', '.'], repoDir); git(['commit', '-m', 'more'], repoDir); git(['push', 'origin', 'agent/stacked-family'], repoDir);
  git(['checkout', 'main'], repoDir);

  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', 'src/lib/tileGrid.ts'), 'src/lib/tileGrid.ts', 'exact');
  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', './src/lib/tileGrid.ts'), 'src/lib/tileGrid.ts', 'leading ./ tolerated');
  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', 'lib/tileGrid.ts', ['src']), 'src/lib/tileGrid.ts', 'prefixed with a configured code dir');
  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', 'tileGrid.ts'), 'src/lib/tileGrid.ts', 'a bare filename with ONE match');
  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', 'dup.ts'), null, 'an ambiguous bare filename is not guessed');
  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', 'dup.ts', ['src']), 'src/b/dup.ts', 'unless exactly one match sits under a configured code dir');
  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', 'src/nope.ts'), null);
  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'lib', 'tileGrid.ts')), false, 'and the working tree (main) really does not have it');
});

test('resolveAtRef: absent path at a valid ref is null; empty path is null', () => {
  const { repoDir } = makeStackedRepo();
  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', 'stacked-only.js'), 'stacked-only.js');
  assert.equal(resolveAtRef(repoDir, 'main', 'stacked-only.js'), null);
  assert.equal(resolveAtRef(repoDir, 'agent/stacked-family', ''), null);
});

test('resolveAtRef throws, naming the ref and path, for a nonexistent ref', () => {
  const { repoDir } = makeStackedRepo();
  assert.throws(() => resolveAtRef(repoDir, 'agent/no-such-branch', 'stacked-only.js'), /agent\/no-such-branch.*stacked-only\.js/);
});

// --- every git call goes through git-env.js runGit (AC-124, rebased 2026-12-10) -------------------------------------------------------
// Load a fresh copy of the module with git-env.js's runGit replaced by a spy (the module destructures runGit at load time).
function loadWithRunGitSpy(impl) {
  const gitEnvPath = require.resolve('./git-env.js');
  const modPath = require.resolve('./stacked-grounding.js');
  require(gitEnvPath);
  const gitEnv = require.cache[gitEnvPath].exports;
  const orig = gitEnv.runGit;
  const calls = [];
  gitEnv.runGit = (args, cwd, extra) => { calls.push({ args, cwd, extra }); return impl(args); };
  delete require.cache[modPath];
  let mod;
  try { mod = require('./stacked-grounding.js'); } finally { gitEnv.runGit = orig; }
  delete require.cache[modPath];
  return { mod, calls };
}

test('resolveAtRef runs refExists, refHasBlob and ls-tree through runGit, each passing only the option it needs', () => {
  const { mod, calls } = loadWithRunGitSpy((args) => {
    if (args[0] === 'rev-parse') return 'abc\n';
    if (args[0] === 'cat-file') return args[2].endsWith(':nested/a.js') ? 'blob\n' : (() => { const e = new Error('missing'); e.status = 128; throw e; })();
    if (args[0] === 'ls-tree') return 'nested/a.js\nother.txt\n';
    return '';
  });
  assert.equal(mod.resolveAtRef('/repo', 'agent/x', 'a.js'), 'nested/a.js');
  assert.deepEqual(calls.map((c) => c.args[0]), ['rev-parse', 'cat-file', 'ls-tree']);
  for (const c of calls) assert.equal(c.cwd, '/repo');
  assert.deepEqual(calls[0].extra, { stdio: ['ignore', 'pipe', 'ignore'] });
  assert.deepEqual(calls[1].extra, { stdio: ['ignore', 'pipe', 'ignore'] });
  assert.deepEqual(calls[2].extra, { maxBuffer: 64 * 1024 * 1024 });
});

test('stacked-grounding.js has no git call of its own: no child_process require and no execFileSync', () => {
  const src = require('fs').readFileSync(require.resolve('./stacked-grounding.js'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(code, /require\(['"]child_process['"]\)/);
  assert.doesNotMatch(code, /\bexecFileSync\s*\(/);
});
