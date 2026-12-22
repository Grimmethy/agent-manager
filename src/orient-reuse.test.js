'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { decideOrientReuse, canReuseOrient, citedFiles, changedBetween, currentSha, textHash } = require('./orient-reuse.js');

const SHA = 'a'.repeat(40);
const task = (over = {}) => ({ id: 't', promptContext: { rawText: 'change updateWidgetCache in src/widget.js' }, orientNotes: 'EDIT LOCATION: src/widget.js:40', orientBaseSha: SHA, ...over });
const hashed = (t) => ({ ...t, orientTextHash: textHash(t) });

test('canReuseOrient: reuse only with notes, a base commit, the same task text and no cited file changed; every refusal says why', () => {
  const t = hashed(task());
  const ask = (tt, changedFiles, env = {}) => canReuseOrient({ task: tt, changedFiles, textHashNow: textHash(tt), env });
  assert.deepEqual(ask(t, []), { reuse: true, why: 'reused notes from aaaaaaa' });
  assert.match(ask(t, ['src/widget.js']).why, /^1 cited file\(s\) changed on the base \(src\/widget\.js\)$/);
  assert.equal(ask(t, ['src/widget.js']).reuse, false);
  assert.deepEqual(ask(t, null), { reuse: false, why: 'git could not compare the base commits' });
  assert.equal(ask(hashed(task({ orientNotes: '  ' })), []).why, 'no notes from an earlier attempt');
  assert.equal(ask(hashed(task({ orientNotes: undefined })), []).reuse, false);
  assert.equal(ask(hashed(task({ orientBaseSha: undefined })), []).why, 'the notes carry no base commit');
  const edited = { ...t, promptContext: { rawText: 'a different request' } };          // orientTextHash is of the old text
  assert.equal(ask(edited, []).why, 'the task text changed');
  assert.equal(ask(task(), []).why, 'the task text changed', 'no stored hash: never reused');
  assert.deepEqual(ask(t, [], { AGENT_MANAGER_ORIENT_REUSE: 'false' }), { reuse: false, why: 'reuse is switched off' });
  assert.equal(ask(t, [], { AGENT_MANAGER_ORIENT_REUSE: 'FALSE ' }).reuse, false);
  assert.equal(canReuseOrient({ task: null, changedFiles: [], textHashNow: 'x', env: {} }).reuse, false);
});

test('citedFiles: repo-relative paths with an extension that exist; no duplicates, nothing outside the repo', () => {
  const notes = 'KEY FILES: src/widget.js:40 -- the cache; `python/dashboard/app.py` and (src/widget.js:12). Also ../outside.js, /etc/passwd.txt, src/missing.js, plain words and v1.2.';
  const exists = (p) => ['/r/src/widget.js', '/r/python/dashboard/app.py'].includes(p);
  assert.deepEqual(citedFiles(notes, '/r', exists), ['src/widget.js', 'python/dashboard/app.py']);
  assert.deepEqual(citedFiles(null, '/r', exists), []);
  assert.deepEqual(citedFiles(notes, '', exists), []);
});

test('changedBetween and currentSha: one git call each, the same commit is no change, and a git error is null', () => {
  const calls = [];
  const git = (args) => { calls.push(args); return args[0] === 'rev-parse' ? `${SHA}\n` : 'src/widget.js\n\n'; };
  assert.equal(currentSha('/r', git), SHA);
  assert.deepEqual(changedBetween('/r', SHA, 'b'.repeat(40), ['src/widget.js', 'src/other.js'], git), ['src/widget.js']);
  assert.deepEqual(calls[1], ['diff', '--name-only', SHA, 'b'.repeat(40), '--', 'src/widget.js', 'src/other.js']);
  assert.deepEqual(changedBetween('/r', SHA, SHA, ['src/widget.js'], () => { throw new Error('not called'); }), []);
  assert.deepEqual(changedBetween('/r', SHA, 'b'.repeat(40), [], () => { throw new Error('not called'); }), []);
  const broken = () => { throw new Error('fatal: bad object'); };
  assert.equal(changedBetween('/r', SHA, 'b'.repeat(40), ['src/widget.js'], broken), null);
  assert.equal(currentSha('/r', broken), null);
  assert.equal(currentSha('/r', () => 'not a sha'), null);
});

test('decideOrientReuse in a real git repo: reused while the cited file is unchanged, orient again once it changes or the text changes; never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-reuse-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q'); git('config', 'user.email', 'test@example.test'); git('config', 'user.name', 'test');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'widget.js'), 'one\n'); fs.writeFileSync(path.join(dir, 'src', 'other.js'), 'one\n');
  git('add', '-A'); git('commit', '-q', '-m', 'first');
  const first = decideOrientReuse({ id: 't', promptContext: { rawText: 'ask' } }, { repoRoot: dir, env: {} });
  assert.equal(first.reuse, false);
  assert.match(first.baseSha, /^[0-9a-f]{40}$/);
  const t = { id: 't', promptContext: { rawText: 'ask' }, orientNotes: 'EDIT LOCATION: src/widget.js:1', orientBaseSha: first.baseSha, orientTextHash: first.textHash };
  assert.equal(decideOrientReuse(t, { repoRoot: dir, env: {} }).reuse, true, 'same commit');
  fs.writeFileSync(path.join(dir, 'src', 'other.js'), 'two\n'); git('commit', '-q', '-am', 'an unrelated file moved the base');
  const still = decideOrientReuse(t, { repoRoot: dir, env: {} });
  assert.equal(still.reuse, true, 'the base moved but the cited file did not');
  assert.notEqual(still.baseSha, first.baseSha);
  fs.writeFileSync(path.join(dir, 'src', 'widget.js'), 'two\n'); git('commit', '-q', '-am', 'the cited file changed');
  assert.match(decideOrientReuse(t, { repoRoot: dir, env: {} }).why, /cited file\(s\) changed on the base \(src\/widget\.js\)/);
  assert.equal(decideOrientReuse({ ...t, orientBaseSha: 'f'.repeat(40) }, { repoRoot: dir, env: {} }).reuse, false, 'a commit git does not know');
  assert.equal(decideOrientReuse(t, { repoRoot: path.join(dir, 'nowhere'), env: {} }).reuse, false);
  assert.equal(decideOrientReuse(null, {}).reuse, false);
  assert.equal(decideOrientReuse(t, { repoRoot: dir, git: () => { throw new Error('boom'); }, env: {} }).baseSha, null);
});
