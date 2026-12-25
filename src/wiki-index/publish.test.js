'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { publishPages } = require('./publish.js');
const { tempDir, git, put, makeRepo, fakeChecker } = require('./fixture.js');

function world(t) {
  const dir = tempDir(t, 'publish');
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const repo = makeRepo(path.join(dir, 'sample'), { 'a.js': 'a\n' });
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'fetch', '-q', 'origin');
  const pipelineDir = path.join(dir, 'pipeline');
  const options = { env: { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), ...fakeChecker(dir) }, pipelineDir, now: () => 1000 };
  return { dir, origin, repo, pipelineDir, options };
}
const PAGE = { path: 'docs/index/sample.md', text: '# m\n' };
const heads = (w) => git(w.repo, 'ls-remote', '--heads', 'origin').trim().split('\n').map((l) => l.split('\t')[1]).sort();

test('the pages go to origin on an agent branch with a task record; the live checkout is not written', (t) => {
  const w = world(t);
  put(w.repo, { 'a.js': 'uncommitted\n' });
  const out = publishPages(w.repo, [PAGE], w.options);
  assert.deepStrictEqual(out, { ok: true, action: 'published', branch: 'agent/adhoc-wiki-index-pages-of-sample-1000' });
  assert.strictEqual(git(w.repo, 'show', `origin/${out.branch}:${PAGE.path}`), PAGE.text);
  assert.strictEqual(git(w.repo, 'diff', '--name-only', 'origin/main', `origin/${out.branch}`), `${PAGE.path}\n`);
  assert.ok(!fs.existsSync(path.join(w.repo, 'docs')));
  assert.strictEqual(git(w.repo, 'status', '--porcelain'), ' M a.js\n');
  assert.strictEqual(git(w.repo, 'worktree', 'list').trim().split('\n').length, 1, 'the scratch worktree is removed');
  const record = JSON.parse(fs.readFileSync(path.join(w.pipelineDir, 'queue', 'done', 'adhoc-wiki-index-pages-of-sample-1000.json'), 'utf8'));
  assert.deepStrictEqual([record.status, record.terminalDisposition, record.source], ['done', 'pending-merge', 'wiki-index']);
});

test('pages equal to main make no branch', (t) => {
  const w = world(t);
  put(w.repo, { [PAGE.path]: PAGE.text });
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '-m', 'page');
  git(w.repo, 'push', '-q', 'origin', 'main');
  assert.deepStrictEqual(publishPages(w.repo, [PAGE], w.options), { ok: true, action: 'none' });
  assert.deepStrictEqual(publishPages(w.repo, [], w.options), { ok: true, action: 'none' });
  assert.deepStrictEqual(heads(w), ['refs/heads/main']);
  assert.ok(!fs.existsSync(w.pipelineDir));
});

test('while an index branch waits no second one is made; once merged the next is; a rejected one is said', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  const next = { ...w.options, now: () => 2000 };
  assert.deepStrictEqual(publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], next), { ok: true, action: 'waiting', branch: first.branch });
  const sha = git(w.repo, 'rev-parse', `origin/${first.branch}`).trim();
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ [first.branch]: { [sha]: { verdict: 'needs-work' } } }) });
  const rejected = publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], next);
  assert.strictEqual(rejected.ok, false);
  assert.match(rejected.reason, /was rejected \(needs-work\)/);
  git(w.repo, 'push', '-q', 'origin', `${sha}:refs/heads/main`);
  assert.strictEqual(publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], next).action, 'published');
});

test('only index pages are published, and a branch that cannot be made is said', (t) => {
  const w = world(t);
  for (const bad of ['src/a.js', 'docs/index/../x.md', 'docs/index/A.md']) {
    assert.match(publishPages(w.repo, [{ path: bad, text: 'x' }], w.options).reason, /only pages under docs\/index/);
  }
  git(w.repo, 'remote', 'remove', 'origin');
  const out = publishPages(w.repo, [PAGE], w.options);
  assert.strictEqual(out.ok, false);
  assert.match(out.reason, /the index branch was not made: git remote failed/);
  assert.match(publishPages(w.repo, [PAGE], { env: w.options.env }).reason, /no pipeline folder/);
});

test('the base is the remote default branch (origin/HEAD), not a stray main', (t) => {
  const dir = tempDir(t, 'publish-master');
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const repo = makeRepo(path.join(dir, 'sample'), { 'a.js': 'a\n' });
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'branch', '-M', 'master');
  git(repo, 'push', '-q', 'origin', 'master');
  // a stray, unrelated one-commit main on the remote
  const other = makeRepo(path.join(dir, 'other'), { 'z.js': 'z\n' });
  git(other, 'branch', '-M', 'main');
  git(other, 'push', '-q', origin, 'main');
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'remote', 'set-head', 'origin', 'master');
  const options = { env: { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), ...fakeChecker(dir) }, pipelineDir: path.join(dir, 'pipeline'), now: () => 1000 };
  const out = publishPages(repo, [PAGE], options);
  assert.strictEqual(out.action, 'published');
  assert.strictEqual(git(repo, 'diff', '--name-only', 'origin/master', `origin/${out.branch}`), `${PAGE.path}\n`);
  assert.strictEqual(git(repo, 'merge-base', 'origin/master', `origin/${out.branch}`).trim(), git(repo, 'rev-parse', 'origin/master').trim());
});

test('without origin/HEAD the base falls back to main, then master', (t) => {
  const w = world(t);
  spawnGitDeleteHead(w.repo);
  const out = publishPages(w.repo, [PAGE], w.options);
  assert.strictEqual(out.action, 'published');
  assert.strictEqual(git(w.repo, 'diff', '--name-only', 'origin/main', `origin/${out.branch}`), `${PAGE.path}\n`);
});
function spawnGitDeleteHead(repo) { try { git(repo, 'remote', 'set-head', 'origin', '-d'); } catch { /* none set */ } }
