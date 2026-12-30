require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Tests for quarantine_dirty_clone in scripts/apply-task.sh: tracked changes are stashed, untracked files are left in place
// (2026-12-15: an app's own untracked content must never be moved). The function is extracted from the script and run under
// bash against a real temporary git repository.
// Run: node --test scripts/apply-task-quarantine.test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const src = fs.readFileSync(path.join(__dirname, 'apply-task.sh'), 'utf8');
const START = src.indexOf('quarantine_dirty_clone() {');
const END = src.indexOf('quarantine_dirty_clone "$APPLY_REPO"');
assert.ok(START >= 0 && END > START, 'quarantine_dirty_clone must sit above its call');
const FN = src.slice(START, END);

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-quarantine-'));
process.on('exit', () => fs.rmSync(WORK, { recursive: true, force: true }));
function git(args, cwd) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }); }

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(WORK, 'repo-'));
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 't@example.com'], repo);
  git(['config', 'user.name', 'T'], repo);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base\n');
  git(['add', 'tracked.txt'], repo);
  git(['commit', '-q', '-m', 'init'], repo);
  return repo;
}
function run(repo) {
  return spawnSync('bash', ['-c', `${FN}\nquarantine_dirty_clone "$1"`, 'bash', repo], { encoding: 'utf8' });
}

test('untracked files under an app data folder stay in place and the notice names them', () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'books', 'the-old-oak-tree'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'books', 'the-old-oak-tree', 'chapter-1.md'), 'once upon a time\n');
  const r = run(repo);
  assert.equal(r.status, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'books', 'the-old-oak-tree', 'chapter-1.md'), 'utf8'), 'once upon a time\n');
  assert.equal(git(['stash', 'list'], repo), '', 'nothing was stashed');
  assert.match(r.stderr, /untracked path element\(s\) in .* left in place \(not stashed, nothing moved\)/);
  assert.match(r.stderr, /books\//);
});

test('tracked changes are still stashed with the label while untracked files stay', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'edited\n');
  fs.writeFileSync(path.join(repo, 'mine.txt'), 'owner file\n');
  const r = run(repo);
  assert.equal(r.status, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), 'base\n', 'tracked edit was stashed away');
  assert.match(git(['stash', 'list'], repo), /dirty-apply-clone quarantine/);
  assert.equal(fs.readFileSync(path.join(repo, 'mine.txt'), 'utf8'), 'owner file\n');
  assert.match(git(['stash', 'show', '--include-untracked', '--name-only', 'stash@{0}'], repo), /tracked\.txt/);
  assert.doesNotMatch(git(['stash', 'show', '--include-untracked', '--name-only', 'stash@{0}'], repo), /mine\.txt/);
  assert.match(r.stderr, /tracked changes stashed/);
});

test('a clean clone prints nothing and stashes nothing', () => {
  const repo = makeRepo();
  const r = run(repo);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.equal(git(['stash', 'list'], repo), '');
});
