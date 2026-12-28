'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { publishPages, rejectedIndexBranch } = require('./publish.js');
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
  assert.strictEqual(publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], next).action, 'published');
  const sha = git(w.repo, 'rev-parse', `origin/${first.branch}`).trim();
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ [first.branch]: { [sha]: { verdict: 'needs-work' } } }) });
  const rejected = publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], next);
  assert.strictEqual(rejected.ok, false);
  assert.match(rejected.reason, /was rejected \(needs-work\)/);
  git(w.repo, 'push', '-q', 'origin', `${sha}:refs/heads/main`);
  assert.strictEqual(publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], { ...next, now: () => 3000 }).action, 'published');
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
const recordOf = (w, branch) => path.join(w.pipelineDir, 'queue', 'done', `${branch.slice('agent/'.length)}.json`);

test('the record keeps the diff of the pushed branch, and has no review fields', (t) => {
  const w = world(t);
  const out = publishPages(w.repo, [PAGE], w.options);
  const record = JSON.parse(fs.readFileSync(recordOf(w, out.branch), 'utf8'));
  assert.strictEqual(record.rawDiff, git(w.repo, 'diff', 'origin/main', `origin/${out.branch}`));
  assert.deepStrictEqual(Object.keys(record).filter((k) => /vote|verdict|approv|review/i.test(k)), []);
});

test('a waiting branch whose record has no rawDiff gets it; the answer stays waiting and no branch is added', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  const file = recordOf(w, first.branch);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete record.rawDiff;
  fs.writeFileSync(file, JSON.stringify(record));
  const before = heads(w);
  const out = publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], { ...w.options, now: () => 2000 });
  assert.strictEqual(out.action, 'published');
  assert.strictEqual(heads(w).length, before.length + 1);
  const back = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(back.rawDiff, git(w.repo, 'diff', 'origin/main', `origin/${first.branch}`));
  assert.strictEqual(back.history[back.history.length - 1].stage, 'diff-recorded');
});

test('a waiting branch whose record already has rawDiff is left unchanged', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  const file = recordOf(w, first.branch);
  const before = fs.readFileSync(file, 'utf8');
  assert.strictEqual(publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], { ...w.options, now: () => 2000 }).action, 'published');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('a page outside the index folder is refused and nothing is pushed', (t) => {
  const w = world(t);
  const before = heads(w);
  assert.match(publishPages(w.repo, [{ path: 'src/a.js', text: 'x' }], w.options).reason, /only pages under/);
  assert.deepStrictEqual(heads(w), before);
});

test('an earlier branch with a waiting verdict does not hold a new publish', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  const sha = git(w.repo, 'rev-parse', `origin/${first.branch}`).trim();
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ [first.branch]: { [sha]: { verdict: 'waiting' } } }) });
  const out = publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], { ...w.options, now: () => 2000 });
  assert.strictEqual(out.action, 'published');
});

test('a rejected waiting branch record is left unchanged, even without rawDiff', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  const file = recordOf(w, first.branch);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete record.rawDiff;
  fs.writeFileSync(file, JSON.stringify(record));
  const before = fs.readFileSync(file, 'utf8');
  const sha = git(w.repo, 'rev-parse', `origin/${first.branch}`).trim();
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ [first.branch]: { [sha]: { verdict: 'needs-work' } } }) });
  const out = publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], { ...w.options, now: () => 2000 });
  assert.strictEqual(out.ok, false);
  assert.match(out.reason, /was rejected \(needs-work\)/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('a branch rejected with verdict discard holds a new publish, and the reason says so', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  const sha = git(w.repo, 'rev-parse', `origin/${first.branch}`).trim();
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ [first.branch]: { [sha]: { verdict: 'discard' } } }) });
  const out = publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], { ...w.options, now: () => 2000 });
  assert.strictEqual(out.ok, false);
  assert.match(out.reason, /was rejected \(discard\)/);
});

test('an agent branch with the prefix and a non-numeric suffix does not hold a new publish', (t) => {
  const w = world(t);
  put(w.repo, { 'docs/index/x.md': 'x\n' });
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '-m', 'unmerged');
  const sha = git(w.repo, 'rev-parse', 'HEAD').trim();
  const extra = 'agent/adhoc-wiki-index-pages-of-sample-1000-extra';
  git(w.repo, 'push', '-q', 'origin', `${sha}:refs/heads/${extra}`);
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ [extra]: { [sha]: { verdict: 'needs-work' } } }) });
  const out = publishPages(w.repo, [PAGE], w.options);
  assert.strictEqual(out.action, 'published');
  assert.strictEqual(out.branch, 'agent/adhoc-wiki-index-pages-of-sample-1000');
});

test('the codebase map is published with the pages when main has none', (t) => {
  const w = world(t);
  const MAP = 'docs/agents/codebase-map.md';
  const out = publishPages(w.repo, [PAGE, { path: MAP, text: '# map\n' }], w.options);
  assert.strictEqual(out.action, 'published');
  assert.strictEqual(git(w.repo, 'diff', '--name-only', 'origin/main', `origin/${out.branch}`), `${MAP}\n${PAGE.path}\n`);
});

test('the codebase map is left out of the index branch when main already has one', (t) => {
  const w = world(t);
  const MAP = 'docs/agents/codebase-map.md';
  put(w.repo, { [MAP]: '# old\n' });
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '-m', 'map');
  git(w.repo, 'push', '-q', 'origin', 'main');
  const out = publishPages(w.repo, [PAGE, { path: MAP, text: '# new\n' }], w.options);
  assert.strictEqual(out.action, 'published');
  assert.strictEqual(git(w.repo, 'diff', '--name-only', 'origin/main', `origin/${out.branch}`), `${PAGE.path}\n`);
});

test('the index commit is titled with the repo name', (t) => {
  const w = world(t);
  const out = publishPages(w.repo, [PAGE], w.options);
  assert.strictEqual(git(w.repo, 'log', '-1', '--format=%s', `origin/${out.branch}`), 'Wiki index pages of sample\n');
});

test('a waiting branch whose task record is missing gets one, with its diff and pages', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  fs.rmSync(recordOf(w, first.branch));
  const out = publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], { ...w.options, now: () => 2000 });
  assert.strictEqual(out.action, 'published');
  const back = JSON.parse(fs.readFileSync(recordOf(w, first.branch), 'utf8'));
  assert.strictEqual(back.rawDiff, git(w.repo, 'diff', 'origin/main', `origin/${first.branch}`));
  assert.deepStrictEqual(back.promptContext.rawText.split('\n').slice(1), [PAGE.path]);
});

test('rejectedIndexBranch gives the reason publishPages refuses with, null when nothing is rejected, and throws without origin', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  assert.strictEqual(rejectedIndexBranch(w.repo, { pipelineDir: w.pipelineDir }), null);
  const sha = git(w.repo, 'rev-parse', `origin/${first.branch}`).trim();
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ [first.branch]: { [sha]: { verdict: 'needs-work' } } }) });
  const reason = `the earlier index branch ${first.branch} was rejected (needs-work)`;
  assert.strictEqual(rejectedIndexBranch(w.repo, { pipelineDir: w.pipelineDir }), reason);
  assert.deepStrictEqual(publishPages(w.repo, [{ ...PAGE, text: '# new\n' }], { ...w.options, now: () => 2000 }), { ok: false, reason });
  git(w.repo, 'remote', 'remove', 'origin');
  assert.throws(() => rejectedIndexBranch(w.repo, { pipelineDir: w.pipelineDir }));
});

function spawnGitDeleteHead(repo) { try { git(repo, 'remote', 'set-head', 'origin', '-d'); } catch { /* none set */ } }

// An index branch with the given verdict, and a different version of the same page on main since: the branch conflicts with main.
function conflicting(w, verdict, reasons) {
  const first = publishPages(w.repo, [PAGE], w.options);
  const sha = git(w.repo, 'rev-parse', `origin/${first.branch}`).trim();
  put(w.repo, { [PAGE.path]: '# other\n' });
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '-m', 'other page');
  git(w.repo, 'push', '-q', 'origin', 'main');
  const verdicts = { [first.branch]: { [sha]: { verdict, reasons } } };
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify(verdicts) });
  return verdicts;
}
const NEW_PAGE = { ...PAGE, text: '# new\n' };

test('a needs-work branch that conflicts with main does not hold a new publish', (t) => {
  const w = world(t);
  conflicting(w, 'needs-work');
  assert.strictEqual(rejectedIndexBranch(w.repo, { pipelineDir: w.pipelineDir }), null);
  assert.deepStrictEqual(publishPages(w.repo, [NEW_PAGE], { ...w.options, now: () => 2000 }), { ok: true, action: 'published', branch: 'agent/adhoc-wiki-index-pages-of-sample-2000' });
});

test('a discarded branch holds a new publish even when it conflicts with main', (t) => {
  const w = world(t);
  conflicting(w, 'discard');
  assert.match(publishPages(w.repo, [NEW_PAGE], { ...w.options, now: () => 2000 }).reason, /was rejected \(discard\)/);
});

test('a conflicting branch discarded because newer ones replaced it does not hold a new publish; one discarded for its content does', (t) => {
  const w = world(t);
  const verdicts = conflicting(w, 'discard', ['Needs-Work worker (discard decision): agent/b, agent/c supersede(s) this branch (newer, mergeable)', 'trial merge into the base: clean']);
  assert.strictEqual(rejectedIndexBranch(w.repo, { pipelineDir: w.pipelineDir }), null);
  const [byHead] = Object.values(verdicts);
  Object.values(byHead)[0].reasons = ['the pages name a private address'];
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify(verdicts) });
  assert.match(rejectedIndexBranch(w.repo, { pipelineDir: w.pipelineDir }), /was rejected \(discard\)/);
});

test('a replaced branch that does not conflict with main still holds a new publish', (t) => {
  const w = world(t);
  const first = publishPages(w.repo, [PAGE], w.options);
  const sha = git(w.repo, 'rev-parse', `origin/${first.branch}`).trim();
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ [first.branch]: { [sha]: { verdict: 'discard', reasons: ['agent/b supersede(s) this branch (newer, mergeable)'] } } }) });
  assert.match(rejectedIndexBranch(w.repo, { pipelineDir: w.pipelineDir }), /was rejected \(discard\)/);
});

test('behind a conflicting branch, one that was rejected for its content still holds a new publish', (t) => {
  const w = world(t);
  const verdicts = conflicting(w, 'needs-work');
  const second = publishPages(w.repo, [NEW_PAGE], { ...w.options, now: () => 2000 });
  const sha = git(w.repo, 'rev-parse', `origin/${second.branch}`).trim();
  put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify({ ...verdicts, [second.branch]: { [sha]: { verdict: 'needs-work' } } }) });
  assert.match(publishPages(w.repo, [{ ...PAGE, text: '# newer\n' }], { ...w.options, now: () => 3000 }).reason, /pages-of-sample-2000 was rejected \(needs-work\)/);
});

// A record function that writes the verdict file, as the dashboard route does.
function recorder(w) {
  const file = path.join(w.pipelineDir, 'queue', 'branch-verdicts.json');
  const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
  return {
    read,
    set: (branch, verdict) => { const all = read(); all[branch] = { [git(w.repo, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0]]: verdict }; put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify(all) }); },
    record: ({ branch, sha, reasons }) => { const all = read(); all[branch] = { [sha]: { verdict: 'discard', reasons, source: 'worker' } }; put(w.pipelineDir, { 'queue/branch-verdicts.json': JSON.stringify(all) }); return true; },
  };
}
const page = (name, text) => ({ path: `docs/index/${name}.md`, text });
const run = (w, at, pages, r) => publishPages(w.repo, pages, { ...w.options, now: () => at, record: r.record });
const shown = (w, branch, name) => git(w.repo, 'show', `origin/${branch}:docs/index/${name}.md`);
const b = (n) => `agent/adhoc-wiki-index-pages-of-sample-${n}`;
const labelOf = (r, n) => Object.values(r.read()[b(n)] || {})[0];

test('one competes: the older waiting branch is labelled replaced and kept', (t) => {
  const w = world(t);
  const r = recorder(w);
  run(w, 1000, [page('a', '# a\n')], r);
  const out = run(w, 2000, [page('b', '# b\n')], r);
  assert.deepStrictEqual(out.replaced, [b(1000)]);
  assert.strictEqual(labelOf(r, 1000).verdict, 'discard');
  assert.match(labelOf(r, 1000).reasons[0], /^Replaced by the newer index branch agent\/adhoc-wiki-index-pages-of-sample-2000, which supersede\(s\) this branch\. Label only/);
  assert.strictEqual(heads(w).length, 3);
});

test('a branch a person judged is never labelled', (t) => {
  for (const source of ['chat', 'manual']) {
    const w = world(t);
    const r = recorder(w);
    run(w, 1000, [page('a', '# a\n')], r);
    r.set(b(1000), { verdict: 'hold', reasons: ['mine'], source });
    const out = run(w, 2000, [page('b', '# b\n')], r);
    assert.strictEqual(out.replaced, undefined);
    assert.strictEqual(labelOf(r, 1000).reasons[0], 'mine');
  }
});

test('a branch that holds anything but generated pages is left alone', (t) => {
  const w = world(t);
  const r = recorder(w);
  run(w, 1000, [page('a', '# a\n')], r);
  git(w.repo, 'checkout', '-q', '-b', 'hand', `origin/${b(1000)}`);
  put(w.repo, { ['a.' + 'js']: 'by hand\n' });
  git(w.repo, 'commit', '-q', '-am', 'hand'); git(w.repo, 'push', '-q', 'origin', `HEAD:refs/heads/${b(1000)}`); git(w.repo, 'checkout', '-q', 'main');
  assert.strictEqual(run(w, 2000, [page('b', '# b\n')], r).replaced, undefined);
  assert.strictEqual(r.read()[b(1000)], undefined);
});

test('a replaced label never stops the next publish, even when the branch still merges cleanly', (t) => {
  const w = world(t);
  const r = recorder(w);
  run(w, 1000, [page('a', '# a\n')], r);
  run(w, 2000, [page('b', '# b\n')], r);
  assert.strictEqual(run(w, 3000, [page('c', '# c\n')], r).action, 'published');
});

test('a label that cannot be recorded does not fail the publish, and the next run tries again', (t) => {
  const w = world(t);
  const r = recorder(w);
  run(w, 1000, [page('a', '# a\n')], r);
  const lines = [];
  t.mock.method(console, 'warn', (line) => lines.push(line));
  const failed = run(w, 2000, [page('b', '# b\n')], { record: () => { throw new Error('down'); } });
  assert.strictEqual(lines.length, 1);
  assert.ok(lines[0].includes(`${b(1000)} was not labelled`), lines[0]);
  assert.deepStrictEqual([failed.ok, failed.action, failed.replaced], [true, 'published', undefined]);
  assert.deepStrictEqual(run(w, 3000, [page('c', '# c\n')], r).replaced, [b(1000), b(2000)]);
});

const AUTO = 'Automated check (touched tests only): ';
test('a verdict about what the branch holds is never written over, even when an unjudged branch sorts first', (t) => {
  for (const verdict of [{ verdict: 'needs-work', reasons: ['the pages name a private address'], source: 'worker' },
    { verdict: 'discard', reasons: ['the pages are wrong'], source: 'worker' },
    { verdict: 'hold', reasons: [`${AUTO}it conflicts with 1 other open branch(es) x; keep one`, 'held for its content'], source: 'worker' }]) {
    const w = world(t);
    const r = recorder(w);
    const unsent = { record: () => false };
    t.mock.method(console, 'warn', () => {});
    run(w, 1000, [page('a', '# a\n')], unsent);
    run(w, 2000, [page('b', '# b\n')], unsent);
    r.set(b(2000), verdict);
    assert.deepStrictEqual(run(w, 3000, [page('c', '# c\n')], r).replaced, [b(1000)]);
    assert.deepStrictEqual(labelOf(r, 2000).reasons, verdict.reasons);
  }
});

test('a rival hold, a conflict with the base and a merge verdict are labelled over', (t) => {
  for (const [verdict, reason] of [['hold', `${AUTO}it conflicts with 1 other open branch(es) that touch the same files (x); keep one`],
    ['needs-work', `${AUTO}the branch conflicts with origin/main in docs/index/a.md; it must be rebased`],
    ['needs-work', 'conflicts with main on: docs/index/a.md'], ['merge', 'docs only']]) {
    const w = world(t);
    const r = recorder(w);
    run(w, 1000, [page('a', '# a\n')], r);
    r.set(b(1000), { verdict, reasons: [reason], source: verdict === 'hold' ? 'worker' : 'deterministic' });
    if (verdict === 'needs-work') { // a needs-work branch that merges cleanly stops publishing: make the conflict it speaks of
      put(w.repo, { 'docs/index/a.md': '# main\n' });
      git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-q', '-m', 'main page'); git(w.repo, 'push', '-q', 'origin', 'main');
    }
    assert.deepStrictEqual(run(w, 2000, [page('b', '# b\n')], r).replaced, [b(1000)], reason);
  }
});

test('an owner decision is never written over, whatever its source', (t) => {
  const w = world(t);
  const r = recorder(w);
  run(w, 1000, [page('a', '# a\n')], r);
  r.set(b(1000), { verdict: 'merge', reasons: ['mine'], source: 'worker', owner_decision: true });
  assert.strictEqual(run(w, 2000, [page('b', '# b\n')], r).replaced, undefined);
  assert.strictEqual(labelOf(r, 1000).reasons[0], 'mine');
});

const { spawn } = require('child_process');
const { postVerdict, verdictUrl } = require('./publish');

// A stand-in for the dashboard in its own process (postVerdict blocks this one): it prints each body and answers with `ok`.
async function fakeDashboard(t, ok) {
  const code = "const s=require('http').createServer((q,a)=>{let d='';q.on('data',(c)=>d+=c);q.on('end',()=>{console.log(JSON.stringify({url:q.url,body:JSON.parse(d)}));a.end(JSON.stringify({results:[{succeeded:"
    + ok + "}]}))})});s.listen(0,'127.0.0.1',()=>console.log(s.address().port))";
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const lines = require('readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const port = (await lines.next()).value;
  return { env: { AGENT_MANAGER_URL: `http://127.0.0.1:${port}/` }, next: async () => JSON.parse((await lines.next()).value) };
}

test('the label goes to the verdict route with source worker, the full sha and the project; a refusal is not a success', async (t) => {
  const sha = 'a'.repeat(40);
  const yes = await fakeDashboard(t, true);
  assert.strictEqual(postVerdict({ repoRoot: '/r', branch: 'agent/x', sha, reasons: ['why'], env: yes.env }), true);
  assert.deepStrictEqual(await yes.next(), { url: '/api/git/branches/verdicts', body: { verdicts: [{ branch: 'agent/x', project: '/r', sha, verdict: 'discard', reasons: ['why'], source: 'worker' }] } });
  const no = await fakeDashboard(t, false);
  assert.strictEqual(postVerdict({ repoRoot: '/r', branch: 'agent/x', sha, reasons: ['why'], env: no.env }), false);
});

test('the default dashboard address is used only for the real environment when none is given', (t) => {
  const saved = process.env.AGENT_MANAGER_URL;
  t.after(() => { if (saved === undefined) delete process.env.AGENT_MANAGER_URL; else process.env.AGENT_MANAGER_URL = saved; });
  delete process.env.AGENT_MANAGER_URL;
  assert.strictEqual(verdictUrl(process.env), 'http://127.0.0.1:7420');
  assert.strictEqual(verdictUrl({}), '');
  process.env.AGENT_MANAGER_URL = 'http://other:1';
  assert.strictEqual(verdictUrl(process.env), 'http://other:1');
});
