'use strict';

// Tests for src/task-reference-check.js: repo-root, path, branch and git-error rules, on temp git repos with a temp HOME.

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { checkTaskReferences } = require('../src/task-reference-check.js');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'trc-test-'));
const HOME = path.join(BASE, 'home');
fs.mkdirSync(HOME);
const savedHome = process.env.HOME;
const savedPath = process.env.PATH;
process.env.HOME = HOME;

after(() => {
  process.env.HOME = savedHome;
  process.env.PATH = savedPath;
  fs.rmSync(BASE, { recursive: true, force: true });
});

function gitIn(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout;
}

function mkRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  gitIn(dir, ['add', '.']);
  gitIn(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  gitIn(dir, ['branch', 'agent/ok']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'present.js'), 'module.exports = 1;\n');
  return dir;
}

function freshRepo() {
  return mkRepo(fs.mkdtempSync(path.join(BASE, 'repo-')));
}

function emptyPathDir() {
  const d = path.join(BASE, 'empty-bin');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function withPath(p, fn) {
  process.env.PATH = p;
  try { return fn(); } finally { process.env.PATH = savedPath; }
}

function taskFor(root, blockedReason) {
  return { generatedForRepoRoot: root, blockedReason };
}

test('a missing repo path is reported as missing', () => {
  const root = freshRepo();
  const r = checkTaskReferences(taskFor(root, 'Edit `src/nope.js` first.'), { checkoutRoot: root });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'missing');
  assert.deepEqual(r.missing, ['src/nope.js']);
});

test('a missing branch is reported as missing', () => {
  const root = freshRepo();
  const r = checkTaskReferences(taskFor(root, 'Rebase onto `agent/gone`.'), { checkoutRoot: root });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'missing');
  assert.deepEqual(r.missing, ['agent/gone']);
});

test('an existing branch and an existing file pass', () => {
  const root = freshRepo();
  const r = checkTaskReferences(taskFor(root, 'Use `agent/ok` and `src/present.js`.'), { checkoutRoot: root });
  assert.deepEqual(r, { ok: true });
});

test('a repo-root mismatch is reported as missing repo-root', () => {
  const root = freshRepo();
  const other = freshRepo();
  const r = checkTaskReferences(taskFor(other, 'Use `agent/ok`.'), { checkoutRoot: root });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'missing');
  assert.deepEqual(r.missing, ['repo-root']);
});

test('an unconfigured checkoutRoot gives the exact reason', () => {
  const r = checkTaskReferences({ blockedReason: 'Use `agent/ok`.' }, {});
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'missing');
  assert.equal(r.reason, 'project checkout not configured');
});

test('no references gives ok and makes no git call', () => {
  const root = freshRepo();
  const r = withPath(emptyPathDir(), () => checkTaskReferences(taskFor(root, 'Just prose, no references.'), { checkoutRoot: root }));
  assert.deepEqual(r, { ok: true });
});

test('git absent from PATH gives git-error for a branch reference', () => {
  const root = freshRepo();
  const r = withPath(emptyPathDir(), () => checkTaskReferences(taskFor(root, 'Use `agent/ok`.'), { checkoutRoot: root }));
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'git-error');
});

test('a .. escape is missing even when a sibling file exists', () => {
  const base = fs.mkdtempSync(path.join(BASE, 'esc-'));
  const root = mkRepo(path.join(base, 'repo'));
  fs.writeFileSync(path.join(base, 'outside.js'), 'x\n');
  const r = checkTaskReferences(taskFor(root, 'See `../outside.js`.'), { checkoutRoot: root });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'missing');
  assert.deepEqual(r.missing, ['../outside.js']);
});

test('a dotted name with no folder is not a path, and a folder name with no dot is a branch', () => {
  const root = freshRepo();
  const r = checkTaskReferences(taskFor(root, 'Keep `NOTES.md` and `agent/ok` as they are.'), { checkoutRoot: root });
  assert.deepEqual(r, { ok: true });
});

test('git-error beats missing when both occur in one task', () => {
  const root = freshRepo();
  const r = withPath(emptyPathDir(), () => checkTaskReferences(taskFor(root, 'Use `src/nope.js` and `agent/ok`.'), { checkoutRoot: root }));
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'git-error');
});
