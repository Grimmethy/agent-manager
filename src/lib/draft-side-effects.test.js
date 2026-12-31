'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  SIDE_EFFECT_PATH_RE, taskWantsDependencyChange, stageDraftChanges, changedFilesOfDiff, unnamedChangedFiles,
} = require('./draft-side-effects.js');

const runGit = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-effects-'));
  runGit(['init', '-q', '-b', 'main'], dir);
  runGit(['config', 'user.email', 't@t'], dir); runGit(['config', 'user.name', 't'], dir);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'App.tsx'), 'const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"libc":"glibc"}\n');
  runGit(['add', '-A'], dir); runGit(['commit', '-q', '-m', 'init'], dir);
  return dir;
}

test('SIDE_EFFECT_PATH_RE matches lockfiles, node_modules and bytecode, not source', () => {
  for (const p of ['package-lock.json', 'web/yarn.lock', 'pnpm-lock.yaml', 'a/b/Cargo.lock', 'node_modules/x/index.js', 'pkg/__pycache__/m.cpython-312.pyc', 'x.pyc']) {
    assert.equal(SIDE_EFFECT_PATH_RE.test(p), true, p);
  }
  for (const p of ['src/App.tsx', 'package.json', 'docs/lock-notes.md', 'src/lockfile.js', 'README.md']) {
    assert.equal(SIDE_EFFECT_PATH_RE.test(p), false, p);
  }
});

test('stageDraftChanges keeps the real change and unstages a rewritten lockfile (the PF incident)', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'src', 'App.tsx'), 'const a = 2;\n');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n'); // what a sandbox `npm install` did
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'i.js'), '1');
  const { excluded } = stageDraftChanges({ worktreeDir: dir, runGit, task: { title: 'Fix a timer leak', promptContext: { rawText: 'clear the timeout' } } });
  assert.deepEqual(excluded.sort(), ['node_modules/x/i.js', 'package-lock.json']);
  const staged = runGit(['diff', '--cached', '--name-only'], dir).trim().split('\n');
  assert.deepEqual(staged, ['src/App.tsx']);
});

test('stageDraftChanges keeps the lockfile when the task is genuinely about dependencies', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  const { excluded } = stageDraftChanges({ worktreeDir: dir, runGit, task: { title: 'Upgrade vite to 6.4', promptContext: { rawText: 'bump the dependency' } } });
  assert.deepEqual(excluded, []);
  assert.deepEqual(runGit(['diff', '--cached', '--name-only'], dir).trim().split('\n'), ['package-lock.json']);
});

// Fake git for stageDraftChanges: files maps path -> { content (index content), added (new file?) }.
function fakeGitObj(files) {
  const calls = [];
  const runGit = (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'add' || args[0] === 'reset') return '';
    if (args[0] === 'show') return files[args[1].slice(1)].content;
    if (args[0] === 'diff' && args.includes('--diff-filter=A')) return Object.keys(files).filter((p) => files[p].added).map((p) => p + '\0').join('');
    if (args[0] === 'diff' && args.includes('--cached')) return Object.keys(files).map((p) => p + '\0').join('');
    throw new Error('unexpected git call: ' + args.join(' '));
  };
  return { runGit, calls };
}
const TAP_RUN = 'TAP version 13\n1..3\nok 1 - a\nok 2 - b\nok 3 - c\n# tests 3\n# pass 3\n# fail 0\n';

test('isSavedTestRun matches TAP output by its header or its three summary lines, not by name or prose', () => {
  const { isSavedTestRun } = require('./draft-side-effects.js');
  assert.equal(isSavedTestRun(TAP_RUN), true);
  assert.equal(isSavedTestRun('  TAP version 14\n'), true);
  assert.equal(isSavedTestRun('# tests 3\n# pass 3\n'), false, 'the # fail line is missing');
  assert.equal(isSavedTestRun('the tests passed, see # pass and # fail in the log'), false);
  assert.equal(isSavedTestRun('const a = 1;\n'), false);
});

test('stageDraftChanges unstages an unnamed new TAP output file and keeps the real change', () => {
  const { runGit, calls } = fakeGitObj({ 'qh-test.out': { content: TAP_RUN, added: true }, 'src/App.tsx': { content: 'const a = 2;\n', added: false } });
  const task = { title: 'Fix a timer leak', promptContext: { rawText: 'clear the timeout in App.tsx' } };
  const { excluded, savedTestRuns } = stageDraftChanges({ worktreeDir: '/fake', runGit, task });
  assert.deepEqual(savedTestRuns, ['qh-test.out']);
  assert.deepEqual(excluded, []);
  assert.deepEqual(calls.filter((c) => c.startsWith('reset')), ['reset -q HEAD -- qh-test.out']);
});

test('stageDraftChanges keeps a new src/ fixture that the task text names, even with TAP content', () => {
  const { runGit, calls } = fakeGitObj({ 'src/lib/fixtures/tap-run.txt': { content: TAP_RUN, added: true } });
  const task = { title: 'Add parser test', promptContext: { rawText: 'add the fixture src/lib/fixtures/tap-run.txt for the parser test' } };
  const { savedTestRuns } = stageDraftChanges({ worktreeDir: '/fake', runGit, task });
  assert.deepEqual(savedTestRuns, []);
  assert.deepEqual(calls.filter((c) => c.startsWith('reset')), []);
});

test('stageDraftChanges keeps a new src/x.js that contains TAP text (source files are never saved runs)', () => {
  const { runGit, calls } = fakeGitObj({ 'src/x.js': { content: TAP_RUN, added: true } });
  const task = { title: 'Add a parser', promptContext: { rawText: 'parse the output' } };
  const { excluded, savedTestRuns } = stageDraftChanges({ worktreeDir: '/fake', runGit, task });
  assert.deepEqual(savedTestRuns, []);
  assert.deepEqual(excluded, []);
  assert.deepEqual(calls.filter((c) => c.startsWith('reset')), []);
});

test('taskWantsDependencyChange looks at the task text, not the model-written plan', () => {
  assert.equal(taskWantsDependencyChange({ title: 'Fix timer', promptContext: { rawText: 'clear it' } }), false);
  assert.equal(taskWantsDependencyChange({ title: 'x', promptContext: { rawText: 'run npm install and commit the lockfile' } }), true);
  assert.equal(taskWantsDependencyChange({ title: 'x', promptContext: { rawText: 'y' }, planResponse: 'npm install to get tsc' }), false);
});

test('changedFilesOfDiff / unnamedChangedFiles: a file nothing mentions is reported; named ones (path or basename) are not', () => {
  const rawDiff = [
    'diff --git a/src/App.tsx b/src/App.tsx', '--- a/src/App.tsx', '+++ b/src/App.tsx', '@@ -1 +1 @@', '-a', '+b',
    'diff --git a/package-lock.json b/package-lock.json', '--- a/package-lock.json', '+++ b/package-lock.json', '@@ -1 +1 @@', '-x', '+y',
    'diff --git a/src/util/helper.ts b/src/util/helper.ts', '--- a/src/util/helper.ts', '+++ b/src/util/helper.ts', '@@ -1 +1 @@', '-x', '+y',
  ].join('\n');
  assert.deepEqual(changedFilesOfDiff(rawDiff), ['src/App.tsx', 'package-lock.json', 'src/util/helper.ts']);
  const task = { title: 'startTour leaks a timer', promptContext: { rawText: 'In src/App.tsx the timeout id is discarded.' }, planResponse: 'Edit App.tsx, and helper.ts for the shared type.', implementResponse: 'Changed App.tsx.', rawDiff };
  assert.deepEqual(unnamedChangedFiles(task), ['package-lock.json']);
  assert.deepEqual(unnamedChangedFiles({ ...task, rawDiff: '' }), []);
});

// deletedFilesOfDiff / unnamedDeletedFiles (2026-12-09, agent-manager task ...1796787293658)
test('deletedFilesOfDiff finds deleted-file-mode and +++ /dev/null deletions, not created or modified files', () => {
  const { deletedFilesOfDiff } = require('./draft-side-effects.js');
  const diff = [
    'diff --git a/old.js b/old.js', 'deleted file mode 100644', '--- a/old.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
    'diff --git a/bare.js b/bare.js', '--- a/bare.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-y',
    'diff --git a/new.js b/new.js', 'new file mode 100644', '--- /dev/null', '+++ b/new.js', '@@ -0,0 +1 @@', '+z',
    'diff --git a/kept.js b/kept.js', '--- a/kept.js', '+++ b/kept.js', '@@ -1 +1 @@', '-a', '+b',
  ].join('\n');
  assert.deepEqual(deletedFilesOfDiff(diff), ['old.js', 'bare.js']);
  assert.deepEqual(deletedFilesOfDiff(''), []);
});

test('deletedFilesOfDiff finds a deletion git writes with no ---/+++ lines (an empty file, a binary file), from a real git diff', () => {
  const { deletedFilesOfDiff } = require('./draft-side-effects.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dse-del-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 0, 255]));
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  fs.rmSync(path.join(dir, 'empty.txt')); fs.rmSync(path.join(dir, 'blob.bin'));
  const diff = git('diff', 'HEAD');
  assert.doesNotMatch(diff, /\+\+\+ \/dev\/null/, 'this diff shape has no +++ line');
  assert.deepEqual(deletedFilesOfDiff(diff).sort(), ['blob.bin', 'empty.txt']);
});

// savedTestRuns (step 1 of 2): a new, unnamed, non-source file holding a saved TAP run is unstaged and reported.
const TAP = 'TAP version 13\n# tests 3\n# pass 3\n# fail 0\n';
function fakeGit({ staged, added, files }, log) {
  return (args) => {
    log.push(args.join(' '));
    if (args[0] === 'add' || args[0] === 'reset') return '';
    if (args[0] === 'diff' && args.includes('--diff-filter=A')) return added.join('\0') + '\0';
    if (args[0] === 'diff') return staged.join('\0') + '\0';
    if (args[0] === 'show') {
      const p = args[1].slice(1);
      if (!(p in files)) throw new Error('no such path');
      return files[p];
    }
    throw new Error('unexpected: ' + args.join(' '));
  };
}

test('isSavedTestRun recognises TAP output and rejects ordinary text', () => {
  const { isSavedTestRun } = require('./draft-side-effects.js');
  assert.equal(isSavedTestRun(TAP), true);
  assert.equal(isSavedTestRun('# tests 3\n# pass 3\n# fail 0'), true);
  assert.equal(isSavedTestRun('const a = 1;\n'), false);
  assert.equal(isSavedTestRun('# tests 3\n# pass 3\n'), false);
});

test('stageDraftChanges unstages an unnamed new saved TAP run and keeps the real change', () => {
  const { stageDraftChanges: stage } = require('./draft-side-effects.js');
  const log = [];
  const git = fakeGit({ staged: ['src/App.tsx', 'qh-test.out'], added: ['qh-test.out'], files: { 'qh-test.out': TAP, 'src/App.tsx': 'const a = 2;\n' } }, log);
  const out = stage({ worktreeDir: '/fake', runGit: git, task: { title: 'Fix a timer leak', promptContext: { rawText: 'clear the timeout' } } });
  assert.deepEqual(out.excluded, []);
  assert.deepEqual(out.savedTestRuns, ['qh-test.out']);
  assert.ok(log.includes('reset -q HEAD -- qh-test.out'));
  assert.ok(!log.some((c) => c.startsWith('reset') && c.includes('src/App.tsx')));
});

test('stageDraftChanges keeps a new file the task text names, even with TAP content', () => {
  const { stageDraftChanges: stage } = require('./draft-side-effects.js');
  const log = [];
  const git = fakeGit({ staged: ['src/fixtures/run.out'], added: ['src/fixtures/run.out'], files: { 'src/fixtures/run.out': TAP } }, log);
  const out = stage({ worktreeDir: '/fake', runGit: git, task: { title: 'Add fixture', promptContext: { rawText: 'add src/fixtures/run.out with the TAP output' } } });
  assert.deepEqual(out, { excluded: [], savedTestRuns: [] });
  assert.ok(!log.some((c) => c.startsWith('reset')));
});

test('stageDraftChanges keeps a new src/x.js even when it contains TAP version', () => {
  const { stageDraftChanges: stage } = require('./draft-side-effects.js');
  const log = [];
  const git = fakeGit({ staged: ['src/x.js'], added: ['src/x.js'], files: { 'src/x.js': TAP } }, log);
  const out = stage({ worktreeDir: '/fake', runGit: git, task: { title: 'x', promptContext: { rawText: 'y' } } });
  assert.deepEqual(out, { excluded: [], savedTestRuns: [] });
  assert.ok(!log.some((c) => c.startsWith('reset')));
});

test('unnamedDeletedFiles counts only the task title and raw text as naming a deletion', () => {
  const { unnamedDeletedFiles } = require('./draft-side-effects.js');
  const rawDiff = 'diff --git a/src/gone.js b/src/gone.js\ndeleted file mode 100644\n--- a/src/gone.js\n+++ /dev/null\n';
  assert.deepEqual(unnamedDeletedFiles({ rawDiff, title: 'x', promptContext: { rawText: 'y' }, planResponse: 'delete src/gone.js' }), ['src/gone.js']);
  assert.deepEqual(unnamedDeletedFiles({ rawDiff, title: 'remove gone.js', promptContext: {} }), []);
  assert.deepEqual(unnamedDeletedFiles({ rawDiff, title: 'x', promptContext: { rawText: 'drop src/gone.js' } }), []);
  assert.deepEqual(unnamedDeletedFiles(null), []);
});

test('stageDraftChanges treats only src/ JS/TS files as source: a saved TAP run outside src/, or a .txt under src/, is unstaged; a src/ .js is kept', () => {
  const { stageDraftChanges: stage } = require('./draft-side-effects.js');
  const log = [];
  const files = ['docs/run.js', 'src/fixtures/run.txt', 'src/App.js'];
  const git = fakeGit({ staged: files, added: files, files: { 'docs/run.js': TAP, 'src/fixtures/run.txt': TAP, 'src/App.js': TAP } }, log);
  const out = stage({ worktreeDir: '/fake', runGit: git, task: { title: 'Add a parser', promptContext: { rawText: 'parse the output' } } });
  assert.deepEqual(out.savedTestRuns, ['docs/run.js', 'src/fixtures/run.txt']);
  assert.deepEqual(out.excluded, []);
  assert.ok(!log.some((c) => c.startsWith('reset') && c.includes('src/App.js')));
});

test('stageDraftChanges stages only onlyPaths when it is a non-empty array, and the whole tree otherwise', () => {
  const task = { title: 'x', promptContext: { rawText: 'y' } };
  const a = fakeGitObj({});
  stageDraftChanges({ worktreeDir: '/fake', runGit: a.runGit, task, onlyPaths: 'src/App.tsx' });
  assert.equal(a.calls[0], 'add -A');
  const b = fakeGitObj({});
  stageDraftChanges({ worktreeDir: '/fake', runGit: b.runGit, task, onlyPaths: [] });
  assert.equal(b.calls[0], 'add -A');
  const c = fakeGitObj({});
  stageDraftChanges({ worktreeDir: '/fake', runGit: c.runGit, task, onlyPaths: ['src/App.tsx'] });
  assert.equal(c.calls[0], 'add -A -- src/App.tsx');
});

// A task that asks for a lock file change keeps it (hexgrid 1798667149368); a mention that says to leave it alone does not.
test('stageDraftChanges keeps a lock file the task asks to change, and still drops one it only says to leave alone', () => {
  const files = { 'Cargo.lock': { content: 'x' }, 'crates/js/Cargo.lock': { content: 'x', added: true }, 'package-lock.json': { content: '{}' } };
  const run = (rawText) => stageDraftChanges({ worktreeDir: '/fake', runGit: fakeGitObj(files).runGit, task: { title: 'Repair the web wrapper', promptContext: { rawText } } });
  assert.deepEqual(run('WANTED: the root Cargo.lock exactly as on main; crates/js/Cargo.lock added.').excluded, ['package-lock.json']);
  assert.deepEqual(run('Fix the parser. Do not change Cargo.lock.\nLeave the Cargo.lock files alone.').excluded, Object.keys(files));
  assert.deepEqual(run('Fix the parser.').excluded, Object.keys(files));
});

test('stageDraftChanges never keeps a lock file under node_modules, or node_modules itself, because the text names it', () => {
  const files = { 'node_modules/x/yarn.lock': { content: 'x' }, 'node_modules/x/index.js': { content: 'x' } };
  const out = stageDraftChanges({ worktreeDir: '/fake', runGit: fakeGitObj(files).runGit, task: { title: 'Update yarn.lock', promptContext: { rawText: 'index.js reads yarn.lock' } } });
  assert.deepEqual(out.excluded, Object.keys(files));
});
