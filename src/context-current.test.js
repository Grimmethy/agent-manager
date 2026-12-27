'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const cc = require('./context-current.js');

const madeDirs = [];
test.after(() => {
  for (const d of madeDirs) fs.rmSync(d, { recursive: true, force: true });
});

const MAP_HEAD = '# Codebase Map\n\n| Thing | Code |\n|---|---|\n';

function mapWith(rows) {
  return MAP_HEAD + rows.join('\n') + '\n';
}

function g(repo, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
  });
}

function put(repo, rel, text) {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

// A real repo: main holds src/old.js and a map citing it; a branch "work" is cut from it.
function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-current-'));
  madeDirs.push(repo);
  g(repo, 'init', '-q', '-b', 'main');
  put(repo, 'src/old.js', 'function alpha() {}\nmodule.exports = { alpha };\n');
  put(repo, 'docs/agents/codebase-map.md', mapWith(['| Old thing | `src/old.js` |']));
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'base');
  g(repo, 'checkout', '-q', '-b', 'work');
  return repo;
}

function commit(repo, msg) {
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', msg);
}

function runCheck(repo) {
  return cc.run({ argv: ['--base', 'main', '--head', 'work'], cwd: repo });
}

test('a source file is a code file that is not a test', () => {
  assert.strictEqual(cc.isSourceFile('src/thing.js'), true);
  assert.strictEqual(cc.isSourceFile('scripts/run.sh'), true);
  assert.strictEqual(cc.isSourceFile('python/dashboard/app.py'), true);
  assert.strictEqual(cc.isSourceFile('src/thing.test.js'), false);
  assert.strictEqual(cc.isSourceFile('tests/helper.py'), false);
  assert.strictEqual(cc.isSourceFile('python/test_thing.py'), false);
  assert.strictEqual(cc.isSourceFile('docs/agents/codebase-map.md'), false);
});

test('the map shorthand: bare app.py and bare js names expand, other bare names do not', () => {
  assert.strictEqual(cc.expandShorthand('app.py'), 'python/dashboard/app.py');
  assert.strictEqual(cc.expandShorthand('workers-tab.js'), 'python/dashboard/static/js/workers-tab.js');
  assert.strictEqual(cc.expandShorthand('src/a.js'), 'src/a.js');
  assert.strictEqual(cc.expandShorthand('policy.py'), null);
});

test('citations: path, line range, #symbol and shorthand are read; prose and non-paths are not', () => {
  const md = [
    'Prose with `src/in-prose.js` is not a row.',
    '| A | `src/a.js:10-20#doThing` and `app.py` and `workers-tab.js` | note `two words.js` and `no-extension` |',
    '- `scripts/b.sh` -- a bullet row',
    '| Escape | `../outside.js` |',
  ].join('\n');
  const c = cc.parseMapCitations(md);
  assert.deepStrictEqual(c.map((x) => x.path), ['src/a.js', 'python/dashboard/app.py', 'python/dashboard/static/js/workers-tab.js', 'scripts/b.sh']);
  assert.strictEqual(c[0].symbol, 'doThing');
  assert.strictEqual(c[1].symbol, null);
});

test('a new source file with no row is a miss and the proposed row is exact', () => {
  const r = cc.checkContextCurrent({ changes: [{ status: 'A', path: 'src/new-thing.js' }], baseMapText: '', headMapText: mapWith([]), readHead: () => null });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(r.misses, [{ kind: 'new-file-uncited', file: 'src/new-thing.js', action: 'add-row', rowText: '| New thing | `src/new-thing.js` | | |' }]);
});

test('a new file that the same diff cites, a new test file and a new doc are not misses', () => {
  const r = cc.checkContextCurrent({
    changes: [{ status: 'A', path: 'src/new-thing.js' }, { status: 'A', path: 'src/new-thing.test.js' }, { status: 'A', path: 'docs/note.md' }],
    baseMapText: '',
    headMapText: mapWith(['| New | `src/new-thing.js` |']),
    readHead: () => null,
  });
  assert.deepStrictEqual(r, { ok: true, misses: [] });
});

test('a removed file that the map still cites is a miss naming the row; removing the row too is fine', () => {
  const base = mapWith(['| Gone | `src/gone.js` |']);
  const still = cc.checkContextCurrent({ changes: [{ status: 'D', path: 'src/gone.js' }], baseMapText: base, headMapText: base, readHead: () => null });
  assert.deepStrictEqual(still.misses, [{ kind: 'removed-file-still-cited', file: 'src/gone.js', action: 'remove-or-update-row', rowText: '| Gone | `src/gone.js` |' }]);
  const fixed = cc.checkContextCurrent({ changes: [{ status: 'D', path: 'src/gone.js' }], baseMapText: base, headMapText: mapWith([]), readHead: () => null });
  assert.strictEqual(fixed.ok, true);
});

test('removing a file the map never cited is not a miss', () => {
  const r = cc.checkContextCurrent({ changes: [{ status: 'D', path: 'src/unlisted.js' }], baseMapText: mapWith([]), headMapText: mapWith([]), readHead: () => null });
  assert.strictEqual(r.ok, true);
});

test('a moved file whose row still names the old path is a miss with the rewritten row', () => {
  const base = mapWith(['| Mover | `src/old-place.js` and `src/other.js` |']);
  const r = cc.checkContextCurrent({ changes: [{ status: 'R', path: 'src/new-place.js', oldPath: 'src/old-place.js' }], baseMapText: base, headMapText: base, readHead: () => null });
  assert.deepStrictEqual(r.misses, [{ kind: 'moved-file-row-not-updated', file: 'src/new-place.js', action: 'update-row', rowText: '| Mover | `src/new-place.js` and `src/other.js` |' }]);
});

test('a moved file whose row now names the new path is fine, and a move of an uncited file needs a row', () => {
  const base = mapWith(['| Mover | `src/old-place.js` |']);
  const head = mapWith(['| Mover | `src/new-place.js` |']);
  assert.strictEqual(cc.checkContextCurrent({ changes: [{ status: 'R', path: 'src/new-place.js', oldPath: 'src/old-place.js' }], baseMapText: base, headMapText: head, readHead: () => null }).ok, true);
  const uncited = cc.checkContextCurrent({ changes: [{ status: 'R', path: 'src/b.js', oldPath: 'src/a.js' }], baseMapText: mapWith([]), headMapText: mapWith([]), readHead: () => null });
  assert.strictEqual(uncited.misses[0].kind, 'new-file-uncited');
});

test('a cited symbol that is gone from a changed file is a miss; one still there is fine', () => {
  const md = mapWith(['| Alpha | `src/old.js:1-2#alpha` |']);
  const gone = cc.checkContextCurrent({ changes: [{ status: 'M', path: 'src/old.js' }], baseMapText: md, headMapText: md, readHead: () => 'function beta() {}' });
  assert.deepStrictEqual(gone.misses, [{ kind: 'cited-symbol-gone', file: 'src/old.js', action: 'update-row', rowText: '| Alpha | `src/old.js:1-2#alpha` |' }]);
  const there = cc.checkContextCurrent({ changes: [{ status: 'M', path: 'src/old.js' }], baseMapText: md, headMapText: md, readHead: () => 'function alpha() {}' });
  assert.strictEqual(there.ok, true);
});

test('name-status output with -z is read for every status, renames carrying both paths', () => {
  const out = 'A\0src/a.js\0M\0src/b.js\0D\0src/c.js\0R100\0src/d.js\0src/e.js\0';
  assert.deepStrictEqual(cc.parseNameStatus(out), [
    { status: 'A', path: 'src/a.js' },
    { status: 'M', path: 'src/b.js' },
    { status: 'D', path: 'src/c.js' },
    { status: 'R', path: 'src/e.js', oldPath: 'src/d.js' },
  ]);
});

test('real repo: a branch that adds a source file without a row is not current, with the row to add', () => {
  const repo = makeRepo();
  put(repo, 'src/fresh.js', 'module.exports = 1;\n');
  commit(repo, 'add fresh');
  const { code, result } = runCheck(repo);
  assert.strictEqual(code, 0);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.misses[0].rowText, '| Fresh | `src/fresh.js` | | |');
});

test('real repo: the same branch with its row in the same diff is current', () => {
  const repo = makeRepo();
  put(repo, 'src/fresh.js', 'module.exports = 1;\n');
  put(repo, 'docs/agents/codebase-map.md', mapWith(['| Old thing | `src/old.js` |', '| Fresh | `src/fresh.js` |']));
  commit(repo, 'add fresh with its row');
  assert.deepStrictEqual(runCheck(repo), { code: 0, result: { ok: true, misses: [] } });
});

test('real repo: a git rename of a cited file is found, and only the branch own changes count (three dots)', () => {
  const repo = makeRepo();
  g(repo, 'mv', 'src/old.js', 'src/renamed.js');
  commit(repo, 'rename');
  g(repo, 'checkout', '-q', 'main');
  put(repo, 'src/main-only.js', 'module.exports = 2;\n');
  commit(repo, 'main moves on with an uncited file');
  g(repo, 'checkout', '-q', 'work');
  const { result } = runCheck(repo);
  assert.deepStrictEqual(result.misses.map((m) => [m.kind, m.file]), [['moved-file-row-not-updated', 'src/renamed.js']]);
  assert.strictEqual(result.misses[0].rowText, '| Old thing | `src/renamed.js` |');
});

test('real repo: a docs-only or test-only branch is current', () => {
  const repo = makeRepo();
  put(repo, 'docs/other.md', 'text\n');
  put(repo, 'src/old.test.js', 'x\n');
  commit(repo, 'docs and test');
  assert.strictEqual(runCheck(repo).result.ok, true);
});

test('a moved file is a miss when only one half of the row update is done: old path still cited, or new path never cited', () => {
  const base = mapWith(['| Mover | `src/old-place.js` |']);
  const bothCited = mapWith(['| Mover | `src/old-place.js` and `src/new-place.js` |']);
  const stillOld = cc.checkContextCurrent({ changes: [{ status: 'R', path: 'src/new-place.js', oldPath: 'src/old-place.js' }], baseMapText: base, headMapText: bothCited, readHead: () => null });
  assert.deepStrictEqual(stillOld.misses.map((m) => m.kind), ['moved-file-row-not-updated']);
  const neither = cc.checkContextCurrent({ changes: [{ status: 'R', path: 'src/new-place.js', oldPath: 'src/old-place.js' }], baseMapText: base, headMapText: mapWith(['| Mover | nothing cited |']), readHead: () => null });
  assert.deepStrictEqual(neither.misses.map((m) => m.kind), ['moved-file-row-not-updated']);
});

test('real repo: what the base branch did after the branch point is not counted against the branch (three dots, not two)', () => {
  const repo = makeRepo();
  g(repo, 'checkout', '-q', 'main');
  put(repo, 'src/lone.js', 'module.exports = 3;\n');
  commit(repo, 'main adds an uncited file');
  g(repo, 'checkout', '-q', 'work');
  g(repo, 'rebase', '-q', 'main');
  put(repo, 'docs/other.md', 'text\n');
  commit(repo, 'work adds docs only');
  g(repo, 'checkout', '-q', 'main');
  g(repo, 'rm', '-q', 'src/lone.js');
  commit(repo, 'main removes the uncited file again');
  g(repo, 'checkout', '-q', 'work');
  assert.deepStrictEqual(runCheck(repo), { code: 0, result: { ok: true, misses: [] } });
});

test('a check that cannot run says why and exits 2: no map at head, bad ref, missing arguments', () => {
  const repo = makeRepo();
  g(repo, 'rm', '-q', 'docs/agents/codebase-map.md');
  commit(repo, 'drop the map');
  const noMap = runCheck(repo);
  assert.strictEqual(noMap.code, 2);
  assert.match(noMap.result.reason, /codebase-map\.md is not readable at work/);
  const badRef = cc.run({ argv: ['--base', 'nope', '--head', 'work'], cwd: repo });
  assert.strictEqual(badRef.code, 2);
  assert.strictEqual(badRef.result.ok, false);
  const noArgs = cc.run({ argv: [], cwd: repo });
  assert.strictEqual(noArgs.code, 2);
  assert.match(noArgs.result.reason, /usage/);
});

test('the real command line prints one JSON line and exits 0 when the check ran, 2 when it could not', () => {
  const repo = makeRepo();
  put(repo, 'src/fresh.js', 'module.exports = 1;\n');
  commit(repo, 'add fresh');
  const script = path.join(__dirname, 'context-current.js');
  const ran = spawnSync(process.execPath, [script, '--base', 'main', '--head', 'work', '--repo', repo], { encoding: 'utf8' });
  assert.strictEqual(ran.status, 0);
  assert.strictEqual(ran.stdout.trim().split('\n').length, 1);
  assert.strictEqual(JSON.parse(ran.stdout).ok, false);
  const failed = spawnSync(process.execPath, [script, '--base', 'main'], { encoding: 'utf8' });
  assert.strictEqual(failed.status, 2);
  assert.strictEqual(JSON.parse(failed.stdout).ok, false);
});
