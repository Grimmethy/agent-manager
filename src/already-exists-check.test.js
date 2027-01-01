'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkTask, decide, targetsOf, baseReader, mode, LEDGER } = require('./already-exists-check.js');

const FILER = 'Create src/size-refactor-filer.js and its test src/size-refactor-filer.test.js. It exports fileRefactorTasks.';
const onBase = (...files) => (p) => files.includes(p);

test('mode: off, on and dry-run; unset or empty is dry-run; anything else throws', () => {
  assert.deepEqual(['off', 'ON', ' on ', '', undefined].map((v) => mode({ AGENT_MANAGER_CLOSE_EXISTING: v })), ['off', 'on', 'on', 'dry-run', 'dry-run']);
  assert.throws(() => mode({ AGENT_MANAGER_CLOSE_EXISTING: 'yes' }), /AGENT_MANAGER_CLOSE_EXISTING.*yes/);
});

test('targetsOf: create targets and other paths, per line', () => {
  assert.deepEqual(targetsOf(FILER), { create: ['src/size-refactor-filer.js', 'src/size-refactor-filer.test.js'], other: [] });
  assert.deepEqual(targetsOf('Create src/a.js.\nUpdate src/b.js to call it.\nRead docs/agents/x.md first.'), { create: ['src/a.js'], other: ['src/b.js', 'docs/agents/x.md'] });
  assert.deepEqual(targetsOf('Add the module src/a.js and wire it into src/b.js'), { create: ['src/a.js'], other: ['src/b.js'] }, 'an edit word after the first path makes the second one an edit');
  assert.deepEqual(targetsOf('Update src/a.js'), { create: [], other: ['src/a.js'] });
  assert.deepEqual(targetsOf('no paths here, a bare name.js is not a repo path'), { create: [], other: [] });
  assert.deepEqual(targetsOf('Create ./src/a.js and create src/a.js'), { create: ['src/a.js'], other: [] }, 'a repeat counts once');
});

test('decide: closes only when every named path is a create target and all of them are on the base', () => {
  assert.deepEqual(decide(FILER, onBase('src/size-refactor-filer.js', 'src/size-refactor-filer.test.js')), { close: true, files: ['src/size-refactor-filer.js', 'src/size-refactor-filer.test.js'], reason: 'all 2 create target(s) are already on the base' });
  assert.equal(decide(FILER, onBase('src/size-refactor-filer.js')).close, false, 'one of two is missing');
  assert.match(decide(FILER, onBase('src/size-refactor-filer.js')).reason, /size-refactor-filer\.test\.js is not on the base yet/);
  const withOther = decide('Create src/a.js and update src/b.js to call it.', onBase('src/a.js', 'src/b.js'));
  assert.equal(withOther.close, false);
  assert.match(withOther.reason, /names other paths that may still need work: src\/b\.js/);
  assert.equal(decide('Fix the bug in src/a.js', onBase('src/a.js')).close, false, 'a fix is not a create');
  assert.equal(decide('', onBase()).close, false);
  assert.equal(decide('Create src/only.js', onBase()).close, false, 'the only path is a create target absent from the base');
});

test('baseReader asks git for origin/master or origin/main and lists a path exactly', () => {
  const calls = [];
  const gitFn = (_r, args) => { calls.push(args.join(' ')); if (args[0] === 'rev-parse') return args.includes('origin/master') ? null : 'sha\n'; return args.includes('src/a.js') ? 'src/a.js\n' : ''; };
  const reader = baseReader('/repo', gitFn);
  assert.equal(reader.base, 'main');
  assert.equal(reader.exists('src/a.js'), true);
  assert.equal(reader.exists('src/b.js'), false);
  assert.ok(calls.some((c) => c === 'ls-tree --name-only origin/main -- src/a.js'), 'it reads the base branch, not the working copy');
  assert.equal(baseReader('/repo', () => null), null);
  assert.equal(baseReader('/repo', (_r, a) => (a[0] === 'ls-tree' ? 'src/a.js-extra\n' : 'sha\n')).exists('src/a.js'), false, 'a longer name is not a match');
});

test('a git spawn failure is recorded as skipped-git-error and never falls through to origin/main', () => {
  const w = world(FILER);
  const calls = [];
  const gitFn = (_r, args) => {
    calls.push(args.join(' '));
    if (args.includes('origin/master')) { const e = new Error('git spawn ENOENT'); e.gitError = true; throw e; }
    return 'sha\n';
  };
  const r = checkTask(w.task, { repoRoot: '/repo', env: w.env, gitFn, now: () => new Date('2026-12-01T10:00:00Z') });
  assert.equal(r, null);
  assert.equal(calls.some((c) => c.includes('origin/main')), false, 'the main ref is never asked for');
  assert.deepEqual(w.rows().map((x) => [x.action, x.taskId, x.reason]), [['skipped-git-error', 't1', 'git spawn ENOENT']]);
});

test('a git failure while reading a path is never a close, and is recorded', () => {
  const w = world(FILER);
  const gitFn = (_r, args) => {
    if (args[0] === 'rev-parse') return 'sha\n';
    const e = new Error('git ls-tree timed out'); e.gitError = true; throw e;
  };
  assert.equal(checkTask(w.task, { repoRoot: '/repo', env: w.env, gitFn }), null);
  assert.deepEqual(w.rows().map((x) => x.action), ['skipped-git-error']);
});

test('an absent ref (non-zero exit, git returns null) is not a failure: null and no skip row', () => {
  const w = world(FILER);
  assert.equal(checkTask(w.task, { repoRoot: '/repo', env: w.env, gitFn: () => null }), null);
  assert.deepEqual(w.rows(), []);
});

test('a real git spawn failure (git not found) reports the error code in the skip row', () => {
  const w = world(FILER);
  const saved = process.env.PATH;
  process.env.PATH = '/nonexistent-dir-for-already-exists-test';
  try {
    assert.equal(checkTask(w.task, { repoRoot: '/repo', env: w.env }), null);
  } finally { process.env.PATH = saved; }
  assert.deepEqual(w.rows().map((x) => [x.action, x.reason]), [['skipped-git-error', 'git rev-parse --verify --quiet origin/master failed: ENOENT']]);
});

test('a plain error (not a git failure) thrown during the check is swallowed and writes no skip row', () => {
  const w = world(FILER);
  const gitFn = () => { throw new Error('boom'); };
  assert.equal(checkTask(w.task, { repoRoot: '/repo', env: w.env, gitFn }), null);
  assert.deepEqual(w.rows(), []);
});

function world(taskText, exists = ['src/size-refactor-filer.js', 'src/size-refactor-filer.test.js']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'already-exists-'));
  const gitFn = (_r, args) => (args[0] === 'rev-parse' ? 'sha\n' : exists.includes(args[args.length - 1]) ? `${args[args.length - 1]}\n` : '');
  const env = { AGENT_MANAGER_INSTANCES_DIR: dir };
  const rows = () => { try { return fs.readFileSync(path.join(dir, LEDGER), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  return { task: { id: 't1', source: 'adhoc', promptContext: { rawText: taskText } }, gitFn, env, rows, dir };
}

test('dry-run (the default): the check answers, a would-park row is written, and mode on writes a parked row', () => {
  const w = world(FILER);
  const r = checkTask(w.task, { repoRoot: '/repo', env: w.env, gitFn: w.gitFn, now: () => new Date('2026-12-01T10:00:00Z') });
  assert.deepEqual([r.mode, r.close, r.base, r.reason], ['dry-run', true, 'master', 'no change needed: src/size-refactor-filer.js, src/size-refactor-filer.test.js are already on master']);
  assert.deepEqual(w.rows(), [{ at: '2026-12-01T10:00:00.000Z', taskId: 't1', mode: 'dry-run', action: 'would-park', files: r.files, base: 'master', reason: r.reason }]);
  const on = checkTask(w.task, { repoRoot: '/repo', env: { ...w.env, AGENT_MANAGER_CLOSE_EXISTING: 'on' }, gitFn: w.gitFn });
  assert.equal(on.mode, 'on');
  assert.equal(w.rows()[1].action, 'parked');
});

test('nothing applies: mode off, a piece with other paths, a missing file, not an adhoc task, git unreadable, a ledger that cannot be written', () => {
  const w = world(FILER);
  assert.equal(checkTask(w.task, { repoRoot: '/repo', env: { ...w.env, AGENT_MANAGER_CLOSE_EXISTING: 'off' }, gitFn: w.gitFn }), null);
  assert.equal(checkTask(world('Create src/a.js and update src/b.js', ['src/a.js', 'src/b.js']).task, { repoRoot: '/repo', env: w.env, gitFn: world('', ['src/a.js', 'src/b.js']).gitFn }), null);
  assert.equal(checkTask(w.task, { repoRoot: '/repo', env: w.env, gitFn: world(FILER, ['src/size-refactor-filer.js']).gitFn }), null);
  assert.equal(checkTask({ ...w.task, source: 'arch_review' }, { repoRoot: '/repo', env: w.env, gitFn: w.gitFn }), null);
  assert.equal(checkTask(w.task, { repoRoot: '/repo', env: w.env, gitFn: () => null }), null);
  assert.equal(checkTask(null, { repoRoot: '/repo', env: w.env, gitFn: w.gitFn }), null);
  const blocked = path.join(os.tmpdir(), `already-exists-file-${process.pid}`);
  fs.writeFileSync(blocked, 'x');
  assert.equal(checkTask(w.task, { repoRoot: '/repo', env: { AGENT_MANAGER_INSTANCES_DIR: path.join(blocked, 'sub') }, gitFn: w.gitFn }).close, true, 'an unwritable ledger does not stop the answer');
});

test('draftTask: dry-run records a history line and drafts as before; on returns blocked with the exact reason and makes no model call', async () => {
  const src = fs.readFileSync(path.join(__dirname, 'local-draft.js'), 'utf8');
  const i = src.indexOf('async function draftTask(task, deps = {}) {');
  const head = src.slice(i, i + 900);
  assert.match(head, /checkAlreadyExists\(task, \{ repoRoot: existingRepoRoot, \.\.\.\(deps\.alreadyExists \|\| \{\}\) \}\)/);
  assert.match(head, /if \(existing\.mode === 'on'\) return \{ succeeded: true, blocked: true, blockedReason: existing\.reason, blockedStage: 'plan' \};/);
  assert.ok(head.indexOf('checkAlreadyExists') < src.indexOf('tryPreDispatchGate(task)', i), 'the check is the first thing the draft does');
  const prevRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'already-exists-repo-'));
  const { draftTask } = require('./local-draft.js');
  const history = [];
  const task = { id: 'adhoc-exists-1796000000001', source: 'adhoc', promptContext: { rawText: FILER }, history };
  const calls = [];
  const w = world(FILER);
  const res = await draftTask(task, { alreadyExists: { env: { ...w.env, AGENT_MANAGER_CLOSE_EXISTING: 'on' }, gitFn: w.gitFn }, runDraftPassesForTest: () => calls.push('model') });
  assert.deepEqual([res.blocked, res.blockedStage, res.blockedReason], [true, 'plan', 'no change needed: src/size-refactor-filer.js, src/size-refactor-filer.test.js are already on master']);
  assert.deepEqual(calls, []);
  assert.ok((task.history || []).some((h) => h.stage === 'already-exists' && /not drafted: no change needed/.test(h.detail)));
  if (prevRoot === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prevRoot;
});

test('draftTask without a configured repo root does not run the check and does not throw from it', async () => {
  const saved = process.env.AGENT_MANAGER_REPO_ROOT;
  delete process.env.AGENT_MANAGER_REPO_ROOT;
  try {
    const src = fs.readFileSync(path.join(__dirname, 'local-draft.js'), 'utf8');
    assert.match(src, /try \{ existingRepoRoot = getConfig\(\)\.repoRoot; \} catch \(_\) \{/);
    assert.match(src, /const existing = existingRepoRoot \? checkAlreadyExists/);
  } finally { if (saved !== undefined) process.env.AGENT_MANAGER_REPO_ROOT = saved; }
});
