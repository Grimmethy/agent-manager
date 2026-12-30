'use strict';

// task.firstBuild (first-build.js): the first draft that built something keeps its facts through every redraft. Real temporary git repositories; no model, no network.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { beginDraftAttempt, recordTier, finalizeDraftAttempt, collapseOldAttempts } = require('./draft-attempt-record.js');
const { recordFirstBuildHead, setDraftDiff, diffBaseOf, summarizeDiffStat, binaryDiffPaths } = require('./first-build.js');

test('summarizeDiffStat keeps only the text section and binaryDiffPaths only the binary one', () => {
  const diff = [
    'diff --git a/x.js b/x.js',
    'index 1..2 100644',
    '--- a/x.js',
    '+++ b/x.js',
    '@@ -1 +1,2 @@',
    '+one',
    '+two',
    '-old',
    'diff --git a/x.png b/x.png',
    'index 3..4 100644',
    'Binary files a/x.png and b/x.png differ',
  ].join('\n');
  assert.deepEqual(summarizeDiffStat(diff), [{ path: 'x.js', added: 2, removed: 1 }]);
  assert.deepEqual(binaryDiffPaths(diff), ['x.png']);
});

test('a rename diff reports the new path', () => {
  const diff = [
    'diff --git a/old.js b/new.js',
    'similarity index 90%',
    'rename from old.js',
    'rename to new.js',
    'index 1..2 100644',
    '--- a/old.js',
    '+++ b/new.js',
    '@@ -1 +1 @@',
    '+a',
    '-b',
  ].join('\n');
  assert.deepEqual(summarizeDiffStat(diff), [{ path: 'new.js', added: 1, removed: 1 }]);
});

const diffOf = (file, lines = ['+a']) => `diff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines.join('\n')}\n`;

// One draft the way local-draft.js runs it: begin, the tier's answer, the task fields it leaves, finalize.
function draft(task, { tierDiff, rawDiff, implementResponse, result = { succeeded: true }, onPersist } = {}) {
  const attempt = beginDraftAttempt(task);
  if (rawDiff !== undefined) task.rawDiff = rawDiff;
  if (implementResponse !== undefined) task.implementResponse = implementResponse;
  if (tierDiff !== undefined) recordTier(attempt, { tier: 'local-agentic-write', rawDiff: tierDiff });
  finalizeDraftAttempt(task, attempt, result, { emitHistory: onPersist || (() => {}) });
  return attempt;
}

test('a record drafted twice still reports the first draft\'s files', () => {
  const task = { id: 't' };
  const first = diffOf('src/a.js', ['+one', '+two', '-three']);
  draft(task, { tierDiff: first, rawDiff: first });
  const second = diffOf('src/b.js') + diffOf('src/b.test.js');
  delete task.rawDiff; // a requeue strips it
  draft(task, { tierDiff: second, rawDiff: second });
  assert.equal(task.firstBuild.built, true);
  assert.equal(task.firstBuild.attemptNo, 1);
  assert.equal(task.firstBuild.from, 'diff');
  assert.deepEqual(task.firstBuild.files, [{ path: 'src/a.js', added: 2, removed: 1 }]);
  assert.equal(task.firstBuild.added, 2);
  assert.equal(task.firstBuild.removed, 1);
});

test('every file is kept, a path with a space included, and the attempt records hold none of the bookkeeping', () => {
  const task = { id: 't' };
  const many = Array.from({ length: 200 }, (_, i) => diffOf(`src/f${i}.js`)).join('') + diffOf('docs/a b.md');
  draft(task, { tierDiff: many, rawDiff: many });
  assert.equal(task.firstBuild.files.length, 201);
  assert.equal(task.firstBuild.files[200].path, 'docs/a b.md');
  assert.ok(!JSON.stringify(task.draftAttempts).includes('diffBefore'));
});

test('the facts are on the record when the persist hook runs', () => {
  const task = { id: 't' };
  let seen = null;
  draft(task, { tierDiff: diffOf('x.js'), onPersist: (t) => { seen = t.firstBuild && t.firstBuild.built; } });
  assert.equal(seen, true);
});

test('a blocked first pass that captured a diff is the first build, even with task.rawDiff empty', () => {
  const task = { id: 't' };
  draft(task, { tierDiff: diffOf('partial.js'), rawDiff: '', result: { succeeded: true, blocked: true } });
  draft(task, { tierDiff: diffOf('later.js'), rawDiff: diffOf('later.js') });
  assert.deepEqual(task.firstBuild.files.map((f) => f.path), ['partial.js']);
});

test('the first non-empty tier diff of an attempt is the one kept', () => {
  const task = { id: 't' };
  const attempt = beginDraftAttempt(task);
  recordTier(attempt, { tier: 'a', rawDiff: '  ' });
  recordTier(attempt, { tier: 'b', rawDiff: diffOf('first.js') });
  recordTier(attempt, { tier: 'c', rawDiff: diffOf('second.js') });
  finalizeDraftAttempt(task, attempt, { succeeded: true });
  assert.deepEqual(task.firstBuild.files.map((f) => f.path), ['first.js']);
});

test('a first attempt that built nothing leaves built:false, and the next build fills it with its own attempt number', () => {
  const task = { id: 't' };
  draft(task, { result: { succeeded: true, blocked: true } });
  assert.deepEqual([task.firstBuild.built, task.firstBuild.attemptNo], [false, 1]);
  draft(task, {});
  assert.deepEqual([task.firstBuild.built, task.firstBuild.attemptNo], [false, 1]);
  draft(task, { rawDiff: diffOf('c.js') }); // a deterministic draft: no tier, task.rawDiff only
  assert.deepEqual([task.firstBuild.built, task.firstBuild.attemptNo], [true, 3]);
});

test('a stale diff left on the record is not read as this attempt\'s build', () => {
  const task = { id: 't', rawDiff: diffOf('stale.js') };
  draft(task, {});
  assert.equal(task.firstBuild.built, false);
});

test('a pre-drafted record\'s supplied diff is its first build', () => {
  const task = { id: 't', preDrafted: true, rawDiff: diffOf('given.js') };
  draft(task, {});
  assert.deepEqual(task.firstBuild.files.map((f) => f.path), ['given.js']);
});

test('a record that had attempts before this field existed is never stamped', () => {
  const task = { id: 't', draftAttempts: [{ attemptNo: 1, outcome: 'blocked', tiers: [] }] };
  draft(task, { tierDiff: diffOf('z.js'), rawDiff: diffOf('z.js') });
  assert.equal(task.firstBuild, undefined);
});

test('the facts outlive the collapse of old attempt records', () => {
  const task = { id: 't' };
  draft(task, { tierDiff: diffOf('keep.js') });
  for (let i = 0; i < 12; i += 1) draft(task, { tierDiff: diffOf(`n${i}.js`) });
  collapseOldAttempts(task.draftAttempts);
  assert.equal(task.draftAttempts[0].collapsed, true);
  assert.deepEqual(task.firstBuild.files.map((f) => f.path), ['keep.js']);
});

test('a Group-B edit set with no captured diff keeps the files it names, with no line counts', () => {
  const task = { id: 't' };
  draft(task, { implementResponse: JSON.stringify([{ mode: 'edit', file: 'e.js', find: 'a', replace: 'b' }, { mode: 'create', file: 'n.js', content: 'x' }]) });
  assert.equal(task.firstBuild.from, 'edit-set');
  assert.deepEqual(task.firstBuild.files, [{ path: 'e.js' }, { path: 'n.js' }]);
  assert.equal(task.firstBuild.added, null);
});

test('prose and proposals are not a build', () => {
  const task = { id: 't' };
  draft(task, { implementResponse: 'RESOLUTION: needs-human-decision' });
  assert.equal(task.firstBuild.built, false);
  const other = { id: 'u' };
  draft(other, { implementResponse: JSON.stringify([{ file: 'x.js', title: 'a proposal' }]) });
  assert.equal(other.firstBuild.built, false);
});

test('the base commit of the draft worktree is recorded and the transient field removed', () => {
  const task = { id: 't' };
  const attempt = beginDraftAttempt(task);
  task._draftBaseSha = 'abc123';
  recordTier(attempt, { tier: 'x', rawDiff: diffOf('b.js') });
  finalizeDraftAttempt(task, attempt, { succeeded: true });
  assert.equal(task.firstBuild.baseSha, 'abc123');
  assert.equal('_draftBaseSha' in task, false);
});

test('the branch head is filled once, and only when the pushed change is the first build', () => {
  const task = { id: 't' };
  const first = diffOf('a.js');
  draft(task, { tierDiff: first, rawDiff: first });
  task.rawDiff = diffOf('other.js');
  recordFirstBuildHead(task, 'wrong');
  assert.equal(task.firstBuild.headSha, null);
  task.rawDiff = first;
  recordFirstBuildHead(task, null);
  assert.equal(task.firstBuild.headSha, null);
  recordFirstBuildHead(task, 'h1');
  recordFirstBuildHead(task, 'h2');
  assert.equal(task.firstBuild.headSha, 'h1');
  recordFirstBuildHead({}, 'h3'); // no first build: nothing happens
});

const SHA = 'a'.repeat(40);

test('a captured diff is on the record with the commit it was made on, through the end of the attempt and for a redraft too', () => {
  const task = { id: 't' };
  for (const [file, sha] of [['a.js', SHA], ['b.js', 'b'.repeat(40)]]) {
    const attempt = beginDraftAttempt(task);
    task._draftBaseSha = sha;
    setDraftDiff(task, diffOf(file));
    finalizeDraftAttempt(task, attempt, { succeeded: true });
    assert.equal(task.rawDiff, diffOf(file));
    assert.equal(diffBaseOf(task), sha);
  }
});

test('no base is read for a diff written some other way, for an empty diff, or when the worktree\'s commit was not known', () => {
  const task = { id: 't', _draftBaseSha: SHA };
  setDraftDiff(task, diffOf('a.js'));
  assert.equal(diffBaseOf({ ...task, rawDiff: diffOf('other.js') }), null);
  setDraftDiff(task, '');
  assert.deepEqual([task.rawDiff, task.draftBase, diffBaseOf(task)], ['', undefined, null]);
  delete task._draftBaseSha;
  setDraftDiff(task, diffOf('a.js'));
  assert.equal(diffBaseOf(task), null);
  assert.equal(diffBaseOf({ rawDiff: diffOf('a.js') }), null);
});

test('the two deterministic drafts put the commit of their worktree on the record', () => {
  const { runOnePassStyleDraft, tryRegisteredDeterministicDraft } = require('./deterministic-draft-registry.js');
  require('./script-extract.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-base-'));
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const repo = path.join(root, 'repo');
  g(root, 'init', '-q', '-b', 'master', 'up');
  fs.writeFileSync(path.join(root, 'up', 'page.html'), '<html><body><script>\nfunction one() {\n  return 1;\n}\nfunction two() {\n  return one();\n}\n</script></body></html>\n');
  g(path.join(root, 'up'), 'add', '.');
  g(path.join(root, 'up'), 'commit', '-q', '-m', 'page');
  g(root, 'clone', '-q', 'up', 'repo');
  const saved = { root: process.env.AGENT_MANAGER_REPO_ROOT, pipe: process.env.AGENT_MANAGER_PIPELINE_DIR };
  process.env.AGENT_MANAGER_REPO_ROOT = repo;
  process.env.AGENT_MANAGER_PIPELINE_DIR = root;
  try {
    const moved = { id: 'move', promptContext: { deterministicApply: 'script-extract', sourceFile: 'page.html', newFile: 'one.js', symbols: ['one'] } };
    tryRegisteredDeterministicDraft(moved, beginDraftAttempt(moved));
    const onePass = { id: 'pass', promptContext: { sourceFile: 'page.html' } };
    runOnePassStyleDraft(onePass, beginDraftAttempt(onePass), () => ({ ok: true, changes: [{ mode: 'create', file: 'n.js', content: 'x\n' }] }), () => ({ label: 'one pass', plan: 'p', implementNote: 'n', implementEvent: 'e' }));
    for (const task of [moved, onePass]) {
      assert.match(task.rawDiff || '', /^diff --git/, JSON.stringify(task.history));
      assert.equal(diffBaseOf(task), g(repo, 'rev-parse', 'HEAD'), task.id);
    }
  } finally {
    for (const [name, value] of [['AGENT_MANAGER_REPO_ROOT', saved.root], ['AGENT_MANAGER_PIPELINE_DIR', saved.pipe]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

// ---- the real callers ------------------------------------------------------------------------------------------------------------------------------------------------

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: ['ignore', 'pipe', 'pipe'] });
  git(work, 'config', 'user.email', 't@example.com');
  git(work, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(work, 'f.txt'), 'one\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'base');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  git(work, 'remote', 'set-head', 'origin', 'main');
  return { root, work, base: git(work, 'rev-parse', 'HEAD') };
}

test('both draft worktree makers leave the base commit on the task', async (t) => {
  const r = repo(t);
  const { captureGroupBDiffInWorktree } = require('./group-b-worktree-diff.js');
  const groupB = { id: `gb-${process.pid}` };
  captureGroupBDiffInWorktree({ repoRoot: r.work, pipelineDir: r.work, implementResponse: JSON.stringify([{ mode: 'create', file: 'n.txt', content: 'x\n' }]), worktreeSuffix: groupB.id, task: groupB });
  assert.equal(groupB._draftBaseSha, r.base);

  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const agentic = { id: `ag-${process.pid}` };
  let during = null;
  await runAgenticDraftInWorktree(agentic, { repoRoot: r.work, runInWorktree: async () => { during = agentic._draftBaseSha; return { response: 'RESOLUTION: no-changes-needed' }; } });
  assert.equal(during, r.base);
});

test('the real git runner reads a branch head, and null for a branch that is not there', (t) => {
  const r = repo(t);
  const { createRealGitRunner } = require('./git-runner.js');
  const runner = createRealGitRunner(r.work);
  assert.equal(runner.headSha('main'), r.base);
  assert.equal(runner.headSha('agent/none'), null);
});

test('a node\'s record package carries the first build back', () => {
  const { buildRecordPackage } = require('./review-package.js');
  const task = { id: 't' };
  draft(task, { tierDiff: diffOf('src/a.js') });
  assert.deepEqual(buildRecordPackage({ record: task, nodeId: 'n' }).record.firstBuild, task.firstBuild);
});
