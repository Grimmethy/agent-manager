'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Empty (0-byte) refs and loose objects left by a crash: real throwaway git repos (an "origin" bare repo and a clone) made in os.tmpdir() and removed after each test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findEmptyGitFiles, healEmptyGitFiles, healAfterGitError, isEmptyFileError, QUARANTINE_DIRNAME } = require('./git-empty-files.js');
const { createRealGitRunner } = require('../git-runner.js');
const { prepareAdhocWorktree, cleanupAdhocWorktree } = require('../agentic-draft-common.js');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
const quiet = () => {};

// origin.git with master and branch feat (two commits); clone/ with packed refs. Returns paths; t.after removes everything.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gef-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  git(root, 'init', '-q', '--bare', '-b', 'master', origin);
  git(root, 'init', '-q', '-b', 'master', seed);
  git(seed, 'config', 'user.email', 'test@localhost'); git(seed, 'config', 'user.name', 'test');
  fs.writeFileSync(path.join(seed, 'f'), '1\n'); git(seed, 'add', 'f'); git(seed, 'commit', '-qm', 'one');
  git(seed, 'remote', 'add', 'origin', origin); git(seed, 'push', '-q', 'origin', 'master');
  git(seed, 'checkout', '-qb', 'feat');
  fs.writeFileSync(path.join(seed, 'g'), '2\n'); git(seed, 'add', 'g'); git(seed, 'commit', '-qm', 'two');
  git(seed, 'push', '-q', 'origin', 'feat');
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'pack-refs', '--all');
  return { root, origin, seed, clone };
}

// A 0-byte loose ref over a valid packed ref -- the 2026-12-07 core-repo state.
function breakRef(clone) {
  const p = path.join(clone, '.git', 'refs', 'remotes', 'origin', 'feat');
  fs.writeFileSync(p, '');
  return p;
}

// A 0-byte loose object: a new commit on origin is fetched loose into the clone, then truncated.
function breakObject({ seed, clone }) {
  fs.writeFileSync(path.join(seed, 'h'), '3\n'); git(seed, 'add', 'h'); git(seed, 'commit', '-qm', 'three'); git(seed, 'push', '-q', 'origin', 'feat');
  git(clone, 'fetch', '-q', 'origin');
  const sha = git(clone, 'rev-parse', 'origin/feat').trim();
  const p = path.join(clone, '.git', 'objects', sha.slice(0, 2), sha.slice(2));
  assert.ok(fs.existsSync(p), 'the fetched commit is a loose object');
  fs.chmodSync(p, 0o644); fs.writeFileSync(p, '');
  return { sha, p };
}

function fetchError(clone) {
  try { git(clone, 'fetch', 'origin'); } catch (e) { return e; }
  return null;
}

test('a 0-byte loose ref over a packed ref breaks fetch; heal moves it to the dated quarantine, logs it, and fetch works again', (t) => {
  const fx = fixture(t);
  const refPath = breakRef(fx.clone);
  const err = fetchError(fx.clone);
  assert.ok(err, 'fetch fails while the empty ref is there');
  assert.ok(isEmptyFileError(err), `the git error is recognised: ${err.message}`);
  const lines = [];
  const heal = healAfterGitError(fx.clone, err, { now: () => new Date('2026-12-07T16:00:00Z'), log: (l) => lines.push(l) });
  const rel = path.join('refs', 'remotes', 'origin', 'feat');
  assert.deepEqual(heal.moved.map((m) => m.from), [rel]);
  const qDir = path.join(fx.clone, '.git', QUARANTINE_DIRNAME, '2026-12-07');
  assert.equal(heal.quarantineDir, qDir);
  assert.ok(!fs.existsSync(refPath), 'the empty ref left refs/');
  assert.ok(fs.existsSync(path.join(qDir, rel)), 'it was moved, not deleted');
  assert.match(fs.readFileSync(path.join(qDir, 'moved.log'), 'utf8'), /refs\/remotes\/origin\/feat/);
  assert.match(lines.join('\n'), /moved 1 empty git file\(s\) aside/);
  assert.equal(fetchError(fx.clone), null, 'fetch succeeds after the heal');
  assert.equal(git(fx.clone, 'rev-parse', 'origin/feat').trim(), git(fx.seed, 'rev-parse', 'feat').trim());
});

test('a 0-byte loose object breaks fetch ("is empty"); heal moves it aside and the next fetch restores it from origin', (t) => {
  const fx = fixture(t);
  const { sha, p } = breakObject(fx);
  const err = fetchError(fx.clone);
  assert.ok(err, 'fetch fails while the empty object is there');
  assert.match(String(err.stderr), /is empty/);
  const heal = healAfterGitError(fx.clone, err, { log: quiet });
  assert.deepEqual(heal.moved.map((m) => m.from), [path.join('objects', sha.slice(0, 2), sha.slice(2))]);
  assert.ok(!fs.existsSync(p) || fs.statSync(p).size > 0);
  assert.equal(fetchError(fx.clone), null, 'fetch succeeds after the heal');
  assert.equal(git(fx.clone, 'cat-file', '-t', sha).trim(), 'commit', 'the object is back');
});

test('an unrelated git error does not scan or move anything', (t) => {
  const fx = fixture(t);
  const refPath = breakRef(fx.clone);
  const heal = healAfterGitError(fx.clone, new Error("fatal: couldn't find remote ref nope"), { log: quiet });
  assert.deepEqual(heal.moved, []);
  assert.ok(fs.existsSync(refPath), 'left in place');
  assert.deepEqual(findEmptyGitFiles(path.join(fx.clone, '.git')), [path.join('refs', 'remotes', 'origin', 'feat')]);
});

test('lock files and non-empty files are never moved; a path with no .git dir is a no-op', (t) => {
  const fx = fixture(t);
  const lock = path.join(fx.clone, '.git', 'refs', 'remotes', 'origin', 'master.lock');
  fs.writeFileSync(lock, '');
  assert.deepEqual(healEmptyGitFiles(fx.clone, { log: quiet }).moved, []);
  assert.ok(fs.existsSync(lock));
  assert.deepEqual(healEmptyGitFiles(path.join(fx.root, 'nowhere'), { log: quiet }).moved, []);
});

test('git-runner fetchMain heals the empty ref and retries once', (t) => {
  const fx = fixture(t);
  breakRef(fx.clone);
  const runner = createRealGitRunner(fx.clone, { sleepMs: () => {}, heal: (repo, e) => healAfterGitError(repo, e, { log: quiet }) });
  runner.fetchMain();   // throws if the fetch still fails
  assert.deepEqual(findEmptyGitFiles(path.join(fx.clone, '.git')), [], 'the empty ref was moved aside');
  assert.equal(git(fx.clone, 'rev-parse', 'origin/feat').trim(), git(fx.seed, 'rev-parse', 'feat').trim());
});

test('prepareAdhocWorktree heals an empty ref before giving up, so executed verification gets its worktree', (t) => {
  const fx = fixture(t);
  breakRef(fx.clone);
  const wt = path.join(fx.root, 'wt');
  const origErr = console.error; console.error = quiet; t.after(() => { console.error = origErr; });
  const prep = prepareAdhocWorktree(fx.clone, 'master', wt, 'throwaway/gef-test');
  assert.equal(prep.ok, true, prep.reason);
  assert.ok(fs.existsSync(path.join(wt, 'f')));
  cleanupAdhocWorktree(fx.clone, wt, 'throwaway/gef-test');
});

test('prepareAdhocWorktree names the moved files when the fetch still fails', (t) => {
  const fx = fixture(t);
  // A commit that exists only in the clone (branch loc), truncated: origin cannot restore it, so the fetch still fails after the heal.
  git(fx.clone, 'config', 'user.email', 'test@localhost'); git(fx.clone, 'config', 'user.name', 'test');
  git(fx.clone, 'checkout', '-qb', 'loc');
  fs.writeFileSync(path.join(fx.clone, 'z'), 'x\n'); git(fx.clone, 'add', 'z'); git(fx.clone, 'commit', '-qm', 'local only');
  const sha = git(fx.clone, 'rev-parse', 'HEAD').trim();
  git(fx.clone, 'checkout', '-q', '--detach', 'origin/master');
  const p = path.join(fx.clone, '.git', 'objects', sha.slice(0, 2), sha.slice(2));
  fs.chmodSync(p, 0o644); fs.writeFileSync(p, '');
  const origErr = console.error; console.error = quiet; t.after(() => { console.error = origErr; });
  const origWarn = console.warn; console.warn = quiet; t.after(() => { console.warn = origWarn; });
  const prep = prepareAdhocWorktree(fx.clone, 'master', path.join(fx.root, 'wt'), 'throwaway/gef-test');
  assert.equal(prep.ok, false);
  assert.match(prep.message, /could not fetch origin\/master/);
  assert.match(prep.message, /bad object refs\/heads\/loc|did not send all necessary objects/, 'the git error naming the broken ref is kept');
  assert.ok(prep.message.includes(`moved 1 empty git file(s) aside`) && prep.message.includes(path.join('objects', sha.slice(0, 2), sha.slice(2))), prep.message);
});
