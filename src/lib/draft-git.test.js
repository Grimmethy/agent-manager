'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { registerDraftWorktree, draftGitCall } = require('./draft-git.js');
const { runGit, prepareAdhocWorktree } = require('../agentic-draft-common.js');
const { captureWorktreeDiff } = require('./git-diff-capture.js');

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...ID, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function setup(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'draft-git-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, 'main');
  const wt = path.join(base, 'wt');
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  fs.writeFileSync(path.join(main, 'a.txt'), 'one\n');
  git(main, 'add', 'a.txt');
  git(main, 'commit', '-q', '-m', 'base');
  git(main, 'worktree', 'add', '-q', '-b', 'draft', wt);
  const marker = path.join(base, 'marker');
  return { base, main, wt, gitDir: path.join(main, '.git', 'worktrees', 'wt'), marker, plant: `touch ${marker}; false` };
}

// Every git call the pipeline makes on a draft worktree.
function pipelineCalls(wt) {
  fs.appendFileSync(path.join(wt, 'a.txt'), 'two\n');
  runGit(['status', '--porcelain'], wt);
  runGit(['add', '-A'], wt);
  runGit(['diff', 'HEAD'], wt);
  const staged = runGit(['diff', '--cached', '--name-only'], wt);
  captureWorktreeDiff({ worktree: wt, revArgs: ['--cached', '--full-index', '--binary'], outFile: path.join(path.dirname(wt), 'capture.diff'), timeoutMs: 20000 });
  runGit([...ID, 'commit', '-q', '-m', 'draft'], wt);
  return staged;
}

// The settings file is compared as a whole, so a changed one stops git before it starts.
function refused(t, plantIt) {
  const s = setup(t);
  git(s.main, 'config', 'extensions.worktreeConfig', 'true');
  assert.equal(registerDraftWorktree(s.main, s.wt), true);
  plantIt(s);
  for (const args of [['status', '--porcelain'], ['add', '-A'], ['diff', '--cached']]) assert.throws(() => runGit(args, s.wt), /changed the settings of its worktree/);
  assert.equal(fs.existsSync(s.marker), false, 'a planted program ran');
}

function check(t, plantIt) {
  const s = setup(t);
  assert.equal(registerDraftWorktree(s.main, s.wt), true);
  plantIt(s);
  const staged = pipelineCalls(s.wt);
  assert.equal(fs.existsSync(s.marker), false, 'a planted program ran');
  assert.match(staged, /a\.txt/);
}

function fakeGitFolder(s) {
  const fake = path.join(s.wt, 'x');
  fs.cpSync(path.join(s.main, '.git'), fake, { recursive: true });
  fs.appendFileSync(path.join(fake, 'config'), `[core]\n\tfsmonitor = ${s.plant}\n\thooksPath = ${path.join(fake, 'h')}\n[diff]\n\texternal = ${s.plant}\n`);
  fs.mkdirSync(path.join(fake, 'h'));
  fs.writeFileSync(path.join(fake, 'h', 'pre-commit'), `#!/bin/sh\ntouch ${s.marker}\n`, { mode: 0o755 });
  return fake;
}

test('a rewritten .git file starts nothing', (t) => check(t, (s) => fs.writeFileSync(path.join(s.wt, '.git'), `gitdir: ${fakeGitFolder(s)}\n`)));

test('a rewritten commondir starts nothing', (t) => check(t, (s) => fs.writeFileSync(path.join(s.gitDir, 'commondir'), `${fakeGitFolder(s)}\n`)));

test('config.worktree with fsmonitor, hooks and a filter stops git', (t) => refused(t, (s) => {
  fs.writeFileSync(path.join(s.gitDir, 'config.worktree'), `[core]\n\tfsmonitor = ${s.plant}\n[filter "p"]\n\tclean = ${s.plant}\n\trequired = true\n`);
  fs.writeFileSync(path.join(s.wt, '.gitattributes'), '*.txt filter=p\n');
}));

test('the empty settings file the drafting sandbox creates does not stop git', (t) => {
  const s = setup(t);
  git(s.main, 'config', 'extensions.worktreeConfig', 'true');
  assert.equal(registerDraftWorktree(s.main, s.wt), true);
  require('../sandbox.js').buildBwrapArgs({ workDir: s.wt, userFilesDir: path.join(s.base, 'user-files') });
  assert.equal(fs.existsSync(path.join(s.gitDir, 'config.worktree')), true, 'the sandbox creates the file');
  assert.doesNotThrow(() => pipelineCalls(s.wt));
  assert.equal(registerDraftWorktree(s.main, s.wt, { finished: true }), true);
  assert.doesNotThrow(() => runGit(['status', '--porcelain'], s.wt));
});

test('a filter whose name no switch can turn off stops git', (t) => refused(t, (s) => {
  fs.writeFileSync(path.join(s.gitDir, 'config.worktree'), `[filter "p=q"]\n\tclean = "${s.plant}"\n`);
  fs.writeFileSync(path.join(s.wt, '.gitattributes'), '*.txt filter=p=q\n');
  fs.appendFileSync(path.join(s.wt, 'a.txt'), 'two\n');
}));

test('a remote that would be fetched for a missing object stops git', (t) => refused(t, (s) => {
  fs.writeFileSync(path.join(s.gitDir, 'config.worktree'), `[remote "p"]\n\turl = ${s.main}\n\tpromisor = true\n\tuploadpack = "${s.plant}"\n`);
  git(s.wt, 'update-index', '--cacheinfo', `100644,${'1'.repeat(40)},a.txt`);
  git(s.wt, 'update-index', '--skip-worktree', 'a.txt');
}));

test('a nested repository listed in the index is refused and starts nothing', (t) => {
  const s = setup(t);
  assert.equal(registerDraftWorktree(s.main, s.wt), true);
  const sub = path.join(s.wt, 'sub');
  fs.mkdirSync(sub);
  git(sub, 'init', '-q');
  fs.writeFileSync(path.join(sub, 'f'), '1\n');
  git(sub, 'add', 'f');
  git(sub, 'commit', '-q', '-m', 's');
  git(s.wt, 'add', 'sub');
  fs.writeFileSync(path.join(s.wt, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
  fs.appendFileSync(path.join(sub, '.git', 'config'), `[core]\n\tfsmonitor = ${s.plant}\n[filter "p"]\n\tclean = ${s.plant}\n`);
  fs.writeFileSync(path.join(sub, '.gitattributes'), 'f filter=p\n');
  fs.writeFileSync(path.join(sub, 'f'), '2\n');
  runGit(['status', '--porcelain'], s.wt);
  runGit(['diff', 'HEAD'], s.wt);
  assert.throws(() => runGit(['diff', '--cached'], s.wt), /made a repository inside its worktree \(sub\)/);
  assert.throws(() => runGit(['add', '-A'], s.wt), /made a repository inside its worktree \(sub\)/);
  assert.throws(() => runGit([...ID, 'commit', '-q', '-m', 'draft'], s.wt), /made a repository/);
  assert.equal(fs.existsSync(s.marker), false, 'a planted program ran');
});


test('a filter set in the main repository still runs, and another folder is left alone', (t) => {
  const s = setup(t);
  assert.equal(registerDraftWorktree(s.main, s.wt), true);
  assert.equal(registerDraftWorktree(s.main, s.base), false);
  git(s.main, 'config', 'filter.mine.clean', `touch ${s.marker}; cat`);
  fs.writeFileSync(path.join(s.wt, '.gitattributes'), '*.txt filter=mine\n');
  fs.appendFileSync(path.join(s.wt, 'a.txt'), 'two\n');
  runGit(['add', '-A'], s.wt);
  assert.equal(fs.existsSync(s.marker), true);
});

test('the worktree the pipeline creates for a draft is registered before anything runs in it', (t) => {
  const s = setup(t);
  const wt = path.join(s.base, 'made');
  const head = git(s.main, 'rev-parse', 'HEAD').trim();
  const branch = git(s.main, 'branch', '--show-current').trim();
  git(s.main, 'remote', 'add', 'origin', s.main);
  const prep = prepareAdhocWorktree(s.main, branch, wt, 'made', [], head);
  assert.equal(prep.ok, true, prep.reason);
  assert.notDeepEqual(draftGitCall(['status'], wt).args, ['status']);
});
