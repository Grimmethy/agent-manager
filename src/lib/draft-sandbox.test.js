'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The draft sandbox's toolchain (2026-09-20, PF HUB0005-01): a private copy of node_modules in the worktree, and a deterministic strip of
// plan-derived criteria that need a toolchain the sandbox does not have. Real git + real cp.
//
// Run: node --test src/lib/draft-sandbox.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { isJsProject, planNodeModules, sandboxHasToolchain, copyNodeModules, copyPythonVenv, repoHasPython, describeWorktreeVenv, dropToolchainCriteria, filterCriteriaForSandbox, externalDependencyLinks, codeBindPaths } = require('./draft-sandbox.js');
const { prepareAdhocWorktree, cleanupAdhocWorktree } = require('../agentic-draft-common.js');

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// A JS project: origin + clone, package.json, .gitignore listing node_modules, and (optionally) an installed node_modules with a .bin symlink.
function makeProject({ installed = true, ignored = true, pkg = true } = {}) {
  const bare = tmp('sbx-origin-'); const repo = tmp('sbx-repo-');
  git(['init', '--bare', '-b', 'main', bare]); git(['clone', bare, repo]);
  git(['config', 'user.email', 't@example.com'], repo); git(['config', 'user.name', 'T'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  if (pkg) fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"p"}\n');
  if (ignored) fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git(['add', '.'], repo); git(['commit', '-m', 'init'], repo); git(['push', 'origin', 'main'], repo);
  if (installed) {
    const nm = path.join(repo, 'node_modules');
    fs.mkdirSync(path.join(nm, 'typescript', 'bin'), { recursive: true }); fs.mkdirSync(path.join(nm, '.bin'));
    fs.writeFileSync(path.join(nm, 'typescript', 'bin', 'tsc'), '#!/bin/sh\necho tsc-ok\n', { mode: 0o755 });
    fs.symlinkSync('../typescript/bin/tsc', path.join(nm, '.bin', 'tsc'));
  }
  return repo;
}

test('planNodeModules: copy / no-project / disabled / absent / too-large', () => {
  assert.equal(planNodeModules(makeProject()).mode, 'copy');
  assert.equal(planNodeModules(makeProject({ pkg: false })).mode, 'no-project');
  assert.equal(planNodeModules(makeProject({ installed: false })).mode, 'absent');
  assert.equal(planNodeModules(makeProject(), { AGENT_MANAGER_DRAFT_NODE_MODULES: 'false' }).mode, 'disabled');
  assert.equal(planNodeModules(makeProject(), { AGENT_MANAGER_DRAFT_NODE_MODULES_MAX_MB: 'nonsense' }).mode, 'copy', 'a bad cap value falls back to the default');
});

test('isJsProject: an empty repo root is not a JS project, even from a cwd that has a package.json', () => {
  const dir = tmp('sbx-cwd-');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"p"}\n');
  const prevCwd = process.cwd();
  process.chdir(dir);
  try {
    assert.equal(isJsProject(''), false);
    assert.equal(planNodeModules('').mode, 'no-project');
  } finally { process.chdir(prevCwd); }
});

test('planNodeModules: a node_modules over the cap is too-large', () => {
  const repo = makeProject();
  fs.writeFileSync(path.join(repo, 'node_modules', 'blob.bin'), Buffer.alloc(3 * 1024 * 1024));
  const r = planNodeModules(repo, { AGENT_MANAGER_DRAFT_NODE_MODULES_MAX_MB: '1' });
  assert.equal(r.mode, 'too-large');
  assert.ok(r.sizeMb >= 3);
  assert.equal(sandboxHasToolchain(repo, { AGENT_MANAGER_DRAFT_NODE_MODULES_MAX_MB: '1' }), false);
  assert.equal(sandboxHasToolchain(repo), true);
});

test('a real worktree gets a PRIVATE COPY: tsc runs there, .bin symlinks survive, git stays clean, and changes never reach the shared checkout', () => {
  const repo = makeProject();
  const wt = path.join(tmp('sbx-wt-parent-'), 'wt');
  const prep = prepareAdhocWorktree(repo, 'main', wt, 'throwaway/adhoc-sbx');
  assert.equal(prep.ok, true);
  assert.equal(prep.nodeModules.copied, true);
  assert.equal(execFileSync(path.join(wt, 'node_modules', '.bin', 'tsc'), { encoding: 'utf8' }).trim(), 'tsc-ok', 'the tool runs through the copied .bin symlink');
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules', '.bin', 'tsc')).isSymbolicLink());
  assert.equal(git(['status', '--porcelain'], wt).trim(), '', 'node_modules is ignored, so the draft diff is unaffected');
  // Isolation: an `npm install`-style change inside the sandbox must not write through.
  fs.writeFileSync(path.join(wt, 'node_modules', 'typescript', 'bin', 'tsc'), 'CLOBBERED');
  fs.rmSync(path.join(wt, 'node_modules', 'typescript'), { recursive: true, force: true });
  assert.equal(fs.readFileSync(path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), 'utf8'), '#!/bin/sh\necho tsc-ok\n', 'the shared copy is untouched');
  cleanupAdhocWorktree(repo, wt, 'throwaway/adhoc-sbx');
  assert.equal(fs.existsSync(wt), false, 'cleanup removes the worktree, copy included');
  assert.equal(fs.existsSync(path.join(repo, 'node_modules', '.bin', 'tsc')), true, 'and never the shared node_modules');
});

test('no copy (and the worktree still succeeds) when node_modules is absent, too large, switched off, or not gitignored', () => {
  const cases = [
    [makeProject({ installed: false }), {}, /no installed node_modules/],
    [makeProject(), { AGENT_MANAGER_DRAFT_NODE_MODULES: 'false' }, /AGENT_MANAGER_DRAFT_NODE_MODULES=false/],
    [makeProject({ ignored: false }), {}, /not gitignored/],
  ];
  for (const [repo, env, why] of cases) {
    const wt = path.join(tmp('sbx-wt-parent-'), 'wt');
    const r = copyNodeModules(repo, (git(['worktree', 'add', wt, '-b', 'b' + Math.random().toString(36).slice(2), 'origin/main'], repo), wt), { env });
    assert.equal(r.copied, false);
    assert.match(r.reason, why);
    assert.equal(fs.existsSync(path.join(wt, 'node_modules')), false);
  }
});

test('a failed copy leaves NO half-installed node_modules behind and never throws', () => {
  const repo = makeProject();
  const wt = path.join(tmp('sbx-wt-parent-'), 'wt');
  git(['worktree', 'add', wt, '-b', 'sbx-fail', 'origin/main'], repo);
  const run = (cmd, args, opts) => {
    if (cmd === 'cp') { fs.mkdirSync(path.join(wt, 'node_modules')); fs.writeFileSync(path.join(wt, 'node_modules', 'partial'), 'x'); throw new Error('no space left on device'); }
    return execFileSync(cmd, args, opts);
  };
  const r = copyNodeModules(repo, wt, { run });
  assert.equal(r.copied, false);
  assert.match(r.reason, /copy failed: no space left/);
  assert.equal(fs.existsSync(path.join(wt, 'node_modules')), false);
});

test('dropToolchainCriteria drops criteria that need to RUN the JS toolchain and keeps the rest', () => {
  const { criteria, dropped } = dropToolchainCriteria([
    '`src/lib/tileGrid.ts` contains exactly one `export function latLngToPx` -- `grep -c` returns 1.',
    '`npx tsc --noEmit` (or the project\'s equivalent type-check command) completes with zero errors.',
    'The build passes: `npm run build` exits 0.',
    'Type-checking the changed file reports no errors.',
    'vitest run src/lib/tileGrid.test.ts passes.',
    '`git diff --name-only` shows only src/lib/tileGrid.ts.',
    'The function is named latLngToPx and returns { px, py }.',
  ]);
  assert.equal(criteria.length, 3);
  assert.equal(dropped.length, 4);
  assert.ok(criteria.every((c) => !/tsc|npm|vitest|Type-check/i.test(c)));
});

test('filterCriteriaForSandbox: only plan-derived criteria, only for a JS project whose sandbox has NO toolchain', () => {
  const tsc = ['`npx tsc --noEmit` reports zero errors.', 'grep -c foo returns 1.'];
  const noDeps = makeProject({ installed: false });
  const withDeps = makeProject();
  const drop = filterCriteriaForSandbox({ criteria: tsc, source: 'plan-derived', repoRoot: noDeps });
  assert.deepEqual(drop.criteria, ['grep -c foo returns 1.']);
  assert.equal(drop.dropped.length, 1);
  assert.equal(filterCriteriaForSandbox({ criteria: tsc, source: 'plan-derived', repoRoot: withDeps }).dropped.length, 0, 'the sandbox CAN run it, so it stays');
  assert.equal(filterCriteriaForSandbox({ criteria: tsc, source: 'promptContext', repoRoot: noDeps }).dropped.length, 0, 'a criterion the task author wrote is never silently dropped');
  assert.equal(filterCriteriaForSandbox({ criteria: tsc, source: 'plan-derived', repoRoot: makeProject({ pkg: false, installed: false }) }).dropped.length, 0, 'not a JS project');
  assert.equal(filterCriteriaForSandbox({ criteria: tsc, source: 'plan-derived', repoRoot: noDeps, env: { AGENT_MANAGER_DRAFT_NODE_MODULES: 'false' } }).dropped.length, 0, 'switched off');
  assert.deepEqual(filterCriteriaForSandbox({ criteria: [], source: 'plan-derived', repoRoot: noDeps }), { criteria: [], dropped: [] });
});

test('a repo whose node_modules is itself a symlink still gets a real, private copy', () => {
  const repo = makeProject({ installed: false });
  const realTree = tmp('sbx-real-nm-');
  fs.mkdirSync(path.join(realTree, 'pkg')); fs.writeFileSync(path.join(realTree, 'pkg', 'index.js'), 'orig');
  fs.symlinkSync(realTree, path.join(repo, 'node_modules'));
  const wt = path.join(tmp('sbx-wt-parent-'), 'wt');
  git(['worktree', 'add', wt, '-b', 'sbx-link', 'origin/main'], repo);
  fs.writeFileSync(path.join(realTree, 'pkg', 'blob.bin'), Buffer.alloc(3 * 1024 * 1024));
  assert.equal(planNodeModules(repo, { AGENT_MANAGER_DRAFT_NODE_MODULES_MAX_MB: '1' }).mode, 'too-large', 'the size cap measures the real tree, not the link');
  assert.equal(copyNodeModules(repo, wt).copied, true);
  assert.equal(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), false, 'a real directory, not a link into the shared tree');
  fs.writeFileSync(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'changed');
  assert.equal(fs.readFileSync(path.join(realTree, 'pkg', 'index.js'), 'utf8'), 'orig');
});

// --- relative links to a sibling checkout (agent-manager-hygiene -> ../agent-manager), relinked in the copy ---

test('a relative node_modules link to a sibling checkout is relinked in the worktree and readable through it', () => {
  const repo = makeProject({ installed: false });
  const sibling = tmp('sbx-sibling-');
  fs.writeFileSync(path.join(sibling, 'index.js'), 'module.exports = 42;\n');
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.symlinkSync(path.relative(path.join(repo, 'node_modules'), sibling), path.join(repo, 'node_modules', 'agent-manager'));
  const wt = path.join(tmp('sbx-wt-parent-'), 'wt');
  git(['worktree', 'add', wt, '-b', 'sbx-sib-' + Math.random().toString(36).slice(2), 'origin/main'], repo);
  const r = copyNodeModules(repo, wt);
  assert.equal(r.copied, true, r.reason);
  assert.deepEqual(r.relinked, ['agent-manager']);
  assert.equal(fs.readFileSync(path.join(wt, 'node_modules', 'agent-manager', 'index.js'), 'utf8'), 'module.exports = 42;\n');
});

test('a relative link inside node_modules/.bin keeps its relative link text in the worktree, and the tool still runs', () => {
  const repo = makeProject();
  const wt = path.join(tmp('sbx-wt-parent-'), 'wt');
  git(['worktree', 'add', wt, '-b', 'sbx-bin-' + Math.random().toString(36).slice(2), 'origin/main'], repo);
  assert.equal(copyNodeModules(repo, wt).copied, true);
  assert.equal(fs.readlinkSync(path.join(wt, 'node_modules', '.bin', 'tsc')), '../typescript/bin/tsc');
  assert.equal(execFileSync(path.join(wt, 'node_modules', '.bin', 'tsc'), { encoding: 'utf8' }).trim(), 'tsc-ok');
});

test('a repo node_modules link that does not resolve makes copyNodeModules return copied:false naming the link', () => {
  const repo = makeProject({ installed: false });
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.symlinkSync('../../sbx-no-such-checkout', path.join(repo, 'node_modules', 'ghost'));
  const wt = path.join(tmp('sbx-wt-parent-'), 'wt');
  git(['worktree', 'add', wt, '-b', 'sbx-ghost-' + Math.random().toString(36).slice(2), 'origin/main'], repo);
  const r = copyNodeModules(repo, wt);
  assert.equal(r.copied, false);
  assert.ok(r.reason && /node_modules\/ghost/.test(r.reason), r.reason);
  assert.equal(fs.existsSync(path.join(wt, 'node_modules')), false, 'no half-relinked copy is left behind');
});

// STDOUT is local-draft.js's machine channel: one JSON result line the worker JSON.parses. #420 logged here with console.log, so every draft that copied
// node_modules read as "draft call failed" (2026-09-20: 58 wasted drafts, 4 tasks to needs-clarification).
test('prepareAdhocWorktree writes NOTHING to stdout, for a copy and for the "no node_modules" note alike; the note goes to stderr', () => {
  for (const installed of [true, false]) {
    const repo = makeProject({ installed });
    const wt = path.join(tmp('sbx-wt-parent-'), 'wt');
    const out = []; const err = [];
    const origWrite = process.stdout.write; const origErr = console.error;
    process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
    console.error = (...a) => { err.push(a.join(' ')); };
    let prep;
    try { prep = prepareAdhocWorktree(repo, 'main', wt, `throwaway/adhoc-stdout-${installed}`); }
    finally { process.stdout.write = origWrite; console.error = origErr; }
    assert.equal(prep.ok, true);
    assert.equal(out.join(''), '', `installed=${installed}: nothing may reach stdout`);
    assert.match(err.join('\n'), /\[draft-sandbox\]/, `installed=${installed}: the note is on stderr`);
    cleanupAdhocWorktree(repo, wt, `throwaway/adhoc-stdout-${installed}`);
  }
});

// --- brain-dump #1745: dependency links to a sibling checkout (agent-manager-hygiene -> ../agent-manager) -----------------------

test('externalDependencyLinks: finds a relative link to a sibling dir and a scoped one; skips links inside node_modules, dangling links and plain dirs', () => {
  const root = tmp('sbx-links-');
  const repo = path.join(root, 'repo'); const nm = path.join(repo, 'node_modules');
  fs.mkdirSync(nm, { recursive: true });
  fs.mkdirSync(path.join(root, 'sibling')); fs.mkdirSync(path.join(root, 'scoped-sibling'));
  fs.symlinkSync('../../sibling', path.join(nm, 'dep'));                       // relative link out of the repo
  fs.mkdirSync(path.join(nm, '@scope'));
  fs.symlinkSync('../../../scoped-sibling', path.join(nm, '@scope', 'pkg'));    // scoped
  fs.mkdirSync(path.join(nm, 'real')); fs.symlinkSync('./real', path.join(nm, 'alias'));      // inside node_modules: not external
  fs.symlinkSync('../../nowhere', path.join(nm, 'dangling'));                  // dangling
  fs.mkdirSync(path.join(nm, 'plain'));                                        // plain dir
  fs.mkdirSync(path.join(nm, '.bin')); fs.symlinkSync('../real', path.join(nm, '.bin', 'x'));
  const found = externalDependencyLinks(repo);
  assert.deepEqual(found.map((l) => l.name).sort(), ['@scope/pkg', 'dep']);
  assert.equal(found.find((l) => l.name === 'dep').target, fs.realpathSync(path.join(root, 'sibling')));
  assert.deepEqual(externalDependencyLinks(path.join(root, 'no-such-repo')), []);
  assert.deepEqual(externalDependencyLinks(root), [], 'a repo with no node_modules');
});

test('codeBindPaths: returns only allowlisted CODE entries of the target, never an env file, queue data, brain dump or .git', () => {
  const t = tmp('sbx-target-');
  for (const d of ['src', 'lib', 'queue', '.git', 'node_modules', 'docs']) fs.mkdirSync(path.join(t, d));
  for (const f of ['package.json', 'agent-manager.env', '.env', 'brain-dump.json', 'index.js', 'notes.md']) fs.writeFileSync(path.join(t, f), 'x');
  const real = fs.realpathSync(t);
  const got = codeBindPaths(t).map((p) => path.relative(real, p)).sort();
  assert.deepEqual(got, ['index.js', 'lib', 'node_modules', 'package.json', 'src']);
  for (const never of ['agent-manager.env', '.env', 'queue', 'brain-dump.json', '.git', 'docs', 'notes.md']) assert.ok(!got.includes(never), never);
  assert.deepEqual(codeBindPaths(path.join(t, 'missing')), []);
});

test('codeBindPaths: an allowlisted entry that is a symlink OUT of the target is dropped', () => {
  const t = tmp('sbx-target-link-'); const outside = tmp('sbx-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
  fs.symlinkSync(outside, path.join(t, 'src'));
  fs.mkdirSync(path.join(t, 'lib'));
  assert.deepEqual(codeBindPaths(t).map((p) => path.basename(p)), ['lib']);
});

// --- describeWorktreeVenv / repoHasPython (2026-12-24): fake worktrees and an injected run, so no interpreter is spawned ---

test('describeWorktreeVenv: a present interpreter that imports pytest but not unittest', () => {
  const wt = tmp('sbx-probe-pytest-');
  fs.mkdirSync(path.join(wt, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.venv', 'bin', 'python'), '');
  const calls = [];
  const run = (cmd, args) => {
    calls.push({ cmd, mod: args[1] });
    if (args[1] === 'import unittest') { const e = new Error('no unittest'); e.status = 1; throw e; }
    return '';
  };
  const r = describeWorktreeVenv(wt, { run });
  const python = path.join(wt, '.venv', 'bin', 'python');
  assert.equal(r.present, true);
  assert.equal(r.python, python);
  assert.deepEqual(r.runners, { unittest: false, pytest: true });
  assert.deepEqual(calls, [{ cmd: python, mod: 'import unittest' }, { cmd: python, mod: 'import pytest' }]);
});

test('describeWorktreeVenv: a missing interpreter is { present:false } and nothing is run', () => {
  const wt = tmp('sbx-probe-missing-');
  let ran = 0;
  const r = describeWorktreeVenv(wt, { run: () => { ran++; return ''; } });
  assert.deepEqual(r, { present: false });
  assert.equal(ran, 0);
});

test('describeWorktreeVenv: a probe that throws is { present:false } and never throws out', () => {
  const wt = tmp('sbx-probe-throws-');
  fs.mkdirSync(path.join(wt, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.venv', 'bin', 'python'), '');
  const r = describeWorktreeVenv(wt, { run: () => { throw new Error('spawn EACCES'); } });
  assert.deepEqual(r, { present: false });
});

test('repoHasPython: true only when <repo>/.venv/bin/python exists', () => {
  const repo = tmp('sbx-haspy-');
  assert.equal(repoHasPython(repo), false, 'no .venv at all');
  fs.mkdirSync(path.join(repo, '.venv', 'bin'), { recursive: true });
  assert.equal(repoHasPython(repo), false, 'a .venv without a python');
  fs.writeFileSync(path.join(repo, '.venv', 'bin', 'python'), '');
  assert.equal(repoHasPython(repo), true);
});

// --- copyPackageNodeModules (2026-10-08): a NESTED package's node_modules, on demand ---------------------------------------------------------------------------
// TaxHarvest/frontend/node_modules was invisible to the review sandbox (copyNodeModules only knows <repoRoot>/node_modules), so frontend tests could never run.
{
  const fs2 = require('node:fs');
  const os2 = require('node:os');
  const path2 = require('node:path');
  const test2 = require('node:test');
  const assert2 = require('node:assert/strict');
  const { copyPackageNodeModules } = require('./draft-sandbox.js');

  const mk = () => {
    const repo = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'cpkg-repo-'));
    const wt = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'cpkg-wt-'));
    fs2.mkdirSync(path2.join(repo, 'app', 'web', 'node_modules', 'vitest'), { recursive: true });
    fs2.writeFileSync(path2.join(repo, 'app', 'web', 'node_modules', 'vitest', 'vitest.mjs'), '//');
    return { repo, wt };
  };
  // A fake `run`: du reports `kb`, git check-ignore passes or throws, cp really copies.
  const runner = ({ kb = 2048, ignored = true } = {}) => (cmd, args) => {
    if (cmd === 'du') return `${kb}\t${args[1]}\n`;
    if (cmd === 'git') { if (!ignored) throw new Error('not ignored'); return ''; }
    if (cmd === 'cp') { fs2.cpSync(args[args.length - 2], args[args.length - 1], { recursive: true }); return ''; }
    throw new Error(`unexpected ${cmd}`);
  };

  test2('copyPackageNodeModules copies <repo>/<pkg>/node_modules to the same place in the worktree, once', () => {
    const { repo, wt } = mk();
    const r = copyPackageNodeModules(repo, wt, 'app/web', { run: runner() });
    assert2.equal(r.copied, true);
    assert2.equal(r.sizeMb, 2);
    assert2.ok(fs2.existsSync(path2.join(wt, 'app', 'web', 'node_modules', 'vitest', 'vitest.mjs')));
    assert2.equal(copyPackageNodeModules(repo, wt, 'app/web', { run: runner() }).already, true, 'a second call is a no-op');
  });

  test2('copyPackageNodeModules reports why it did not copy: not installed, too large, not gitignored, switched off', () => {
    const { repo, wt } = mk();
    assert2.match(copyPackageNodeModules(repo, wt, 'app/api', { run: runner() }).reason, /app\/api\/node_modules is not installed in the repo \(run npm ci in app\/api\)/);
    const big = copyPackageNodeModules(repo, wt, 'app/web', { run: runner({ kb: 900 * 1024 }) });
    assert2.equal(big.copied, false);
    assert2.match(big.reason, /900 MB \(cap 800 MB\)/);
    assert2.equal(fs2.existsSync(path2.join(wt, 'app', 'web', 'node_modules')), false, 'nothing partial is left behind');
    assert2.match(copyPackageNodeModules(repo, wt, 'app/web', { run: runner({ ignored: false }) }).reason, /not gitignored/);
    assert2.match(copyPackageNodeModules(repo, wt, 'app/web', { run: runner(), env: { AGENT_MANAGER_DRAFT_NODE_MODULES: 'false' } }).reason, /AGENT_MANAGER_DRAFT_NODE_MODULES=false/);
  });

  test2('copyPackageNodeModules never leaves a partial copy when cp fails, and never throws', () => {
    const { repo, wt } = mk();
    const failingCp = (cmd, args) => { if (cmd === 'cp') { fs2.mkdirSync(args[args.length - 1], { recursive: true }); throw new Error('disk full'); } return cmd === 'du' ? '10\tx' : ''; };
    const r = copyPackageNodeModules(repo, wt, 'app/web', { run: failingCp });
    assert2.equal(r.copied, false);
    assert2.match(r.reason, /copy failed: disk full/);
    assert2.equal(fs2.existsSync(path2.join(wt, 'app', 'web', 'node_modules')), false);
  });
}


// --- copyPythonVenv (2026-10-23, chat plugin HUB0008-03) ------------------------------------------------------------------------------------
// A Python repo's draft could not import flask in the sandbox (no .venv in a tracked-files-only worktree) and reported tests it had not really run.
// A REAL venv (python3 -m venv --without-pip) with a module planted in its site-packages, so the test proves the COPY imports it from the worktree.

function makePythonProject({ ignored = true, venv = true } = {}) {
  const bare = tmp('sbx-py-origin-'); const repo = tmp('sbx-py-repo-');
  git(['init', '--bare', '-b', 'main', bare]); git(['clone', bare, repo]);
  git(['config', 'user.email', 't@example.com'], repo); git(['config', 'user.name', 'T'], repo);
  fs.writeFileSync(path.join(repo, 'app.py'), 'x = 1\n');
  if (ignored) fs.writeFileSync(path.join(repo, '.gitignore'), '.venv/\n');
  git(['add', '.'], repo); git(['commit', '-m', 'init'], repo); git(['push', 'origin', 'main'], repo);
  if (venv) {
    execFileSync('python3', ['-m', 'venv', '--without-pip', path.join(repo, '.venv')], { stdio: 'pipe' });
    const sp = execFileSync(path.join(repo, '.venv', 'bin', 'python'), ['-c', 'import sysconfig;print(sysconfig.get_paths()["purelib"])'], { encoding: 'utf8' }).trim();
    fs.mkdirSync(sp, { recursive: true });
    fs.writeFileSync(path.join(sp, 'flask_stand_in.py'), 'MARK = "from-the-venv"\n');
  }
  return repo;
}
const worktreeOf = (repo) => { const wt = path.join(tmp('sbx-py-wt-'), 'wt'); git(['worktree', 'add', wt, '-b', `b-${path.basename(wt)}-${Date.now()}`, 'origin/main'], repo); return wt; };

test('copyPythonVenv: the worktree gets a private venv whose python imports the repo\'s installed packages', () => {
  const repo = makePythonProject(); const wt = worktreeOf(repo);
  assert.equal(fs.existsSync(path.join(wt, '.venv')), false, 'a fresh worktree has no venv (gitignored, untracked)');
  const r = copyPythonVenv(repo, wt);
  assert.equal(r.copied, true, JSON.stringify(r));
  const out = execFileSync(path.join(wt, '.venv', 'bin', 'python'), ['-c', 'import flask_stand_in;print(flask_stand_in.MARK)'], { encoding: 'utf8', cwd: wt }).trim();
  assert.equal(out, 'from-the-venv');
  const where = execFileSync(path.join(wt, '.venv', 'bin', 'python'), ['-c', 'import flask_stand_in;print(flask_stand_in.__file__)'], { encoding: 'utf8', cwd: wt }).trim();
  assert.ok(where.startsWith(fs.realpathSync(wt)) || where.startsWith(wt), `the import comes from the COPY, not the shared venv: ${where}`);
  assert.equal(fs.lstatSync(path.join(wt, '.venv')).isSymbolicLink(), false, 'a private copy, not a link into the shared venv');
  fs.writeFileSync(path.join(wt, '.venv', 'stray.txt'), 'a stray pip install would write here');
  assert.equal(fs.existsSync(path.join(repo, '.venv', 'stray.txt')), false, 'nothing written in the sandbox reaches the shared venv');
  assert.equal(copyPythonVenv(repo, wt).already, true, 'a second call is a no-op');
});

test('copyPythonVenv: a regular-file bin/python (not a symlink) counts as a python and is copied', () => {
  const repo = makePythonProject({ venv: false });
  fs.mkdirSync(path.join(repo, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.venv', 'bin', 'python'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
  const wt = worktreeOf(repo);
  const r = copyPythonVenv(repo, wt);
  assert.equal(r.copied, true, JSON.stringify(r));
  assert.ok(fs.statSync(path.join(wt, '.venv', 'bin', 'python')).isFile());
});

test('copyPythonVenv: not copied when the repo does not ignore .venv, has none, is over the cap, or it is switched off', () => {
  const notIgnored = makePythonProject({ ignored: false });
  assert.match(copyPythonVenv(notIgnored, worktreeOf(notIgnored)).reason, /not gitignored/);
  const none = makePythonProject({ venv: false });
  assert.match(copyPythonVenv(none, worktreeOf(none)).reason, /no \.venv/);
  const big = makePythonProject();
  const huge = path.join(big, '.venv', 'blob.bin'); fs.writeFileSync(huge, Buffer.alloc(3 * 1024 * 1024));
  const capped = copyPythonVenv(big, worktreeOf(big), { env: { ...process.env, AGENT_MANAGER_DRAFT_NODE_MODULES_MAX_MB: '1' } });
  assert.equal(capped.copied, false); assert.match(capped.reason, /cap 1 MB/);
  const off = makePythonProject();
  assert.match(copyPythonVenv(off, worktreeOf(off), { env: { ...process.env, AGENT_MANAGER_DRAFT_VENV: 'false' } }).reason, /AGENT_MANAGER_DRAFT_VENV=false/);
});

test('prepareAdhocWorktree gives a Python repo\'s worktree its venv (and a repo without one is unaffected)', () => {
  const repo = makePythonProject(); const wt = path.join(tmp('sbx-py-prep-'), 'wt');
  const prep = prepareAdhocWorktree(repo, 'main', wt, `adhoc-py-${Date.now()}`);
  assert.equal(prep.ok, true);
  assert.ok(fs.existsSync(path.join(wt, '.venv', 'bin', 'python')), 'the venv is there when the draft starts');
  const plain = makeProject({ installed: false }); const wt2 = path.join(tmp('sbx-js-prep-'), 'wt');
  assert.equal(prepareAdhocWorktree(plain, 'main', wt2, `adhoc-js-${Date.now()}`).ok, true);
  assert.equal(fs.existsSync(path.join(wt2, '.venv')), false);
});
