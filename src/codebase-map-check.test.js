'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { checkCodebaseMap } = require('./codebase-map-check.js');
const { tempDir, makeRepo, fakeWikilink } = require('./wiki-index/fixture.js');

const MAP = 'docs/agents/codebase-map.md';
const table = (rows) => `# Map\n\n| What | Context |\n|---|---|\n${rows}\n`;
const run = (t, files, options = {}) => {
  const dir = tempDir(t, 'mapcheck');
  const repo = makeRepo(path.join(dir, 'sample'), files);
  return { dir, repo, answer: checkCodebaseMap(repo, { env: {}, wikilinkBin: fakeWikilink(dir), skillsDir: '', ...options }) };
};

test('a true map is fresh and its links are checked', (t) => {
  const map = table('| `src/a.js:1-2#go` | [[doc/page]] |');
  const files = { [MAP]: map, 'src/a.js': 'function go() {}\n\n', 'docs/page.md': '# p\n' };
  const { answer } = run(t, files);
  const links = { malformed: [], checked: true, unresolved: [] };
  assert.deepStrictEqual(answer, { ok: true, map: 'present', missing: [], drifted: [], overruns: [], links });
});

test('a missing file, a drifted symbol, a long range, a bad cell and a dead link are each named', (t) => {
  const rows = [
    '| `src/gone.js` | [[doc/none]] |',
    '| `src/a.js:1-9#other` | see |',
  ];
  const { answer } = run(t, { [MAP]: table(rows.join('\n')), 'src/a.js': 'a\n' });
  assert.strictEqual(answer.ok, false);
  assert.deepStrictEqual(answer.missing, ['src/gone.js -> src/gone.js']);
  assert.deepStrictEqual(answer.drifted, ['src/a.js#other -> src/a.js']);
  assert.deepStrictEqual(answer.overruns, ['src/a.js:1-9 -> src/a.js (file has 1 lines)']);
  assert.match(answer.links.malformed[0], /not a plain \[\[slug\]\]: see/);
  assert.match(answer.links.unresolved[0], /\[\[doc\/none\]\] does not resolve/);
});

test('shorthand comes from the options, else from the repo rules file', (t) => {
  const files = { [MAP]: table('| `app.py` | \u2014 |'), 'web/app.py': 'x\n' };
  assert.deepStrictEqual(run(t, files).answer.missing, ['app.py -> app.py']);
  assert.deepStrictEqual(run(t, files, { shorthand: [{ match: '^app\\.py$', path: 'web/app.py' }] }).answer.missing, []);
  const rules = { 'docs/agents/codebase-map-shorthand.json': '[{"match":"^app\\\\.py$","path":"web/app.py"}]' };
  assert.strictEqual(run(t, { ...files, ...rules }).answer.ok, true);
  const bad = run(t, { ...files, 'docs/agents/codebase-map-shorthand.json': '{' }).answer;
  assert.deepStrictEqual([bad.ok, /cannot be used/.test(bad.reason)], [false, true]);
});

test('without the wikilink command the answer says links not checked and why', (t) => {
  const files = { [MAP]: table('| x | [[doc/page]] |') };
  for (const bin of ['', '/nowhere/wikilink']) {
    const { answer } = run(t, files, { wikilinkBin: bin });
    assert.strictEqual(answer.links.checked, false);
    assert.match(answer.links.reason, /wikilink command/);
  }
});

test('a repo without a map is answered as missing; the command prints the answer', (t) => {
  const { repo, answer } = run(t, { 'a.txt': 'a' });
  assert.deepStrictEqual([answer.ok, answer.map], [false, 'missing']);
  const done = spawnSync(process.execPath, [path.join(__dirname, 'codebase-map-check.js'), repo], { encoding: 'utf8' });
  assert.deepStrictEqual([done.status, JSON.parse(done.stdout).map], [1, 'missing']);
});

test('one fault of one kind is enough to make a map not fresh', (t) => {
  const cases = [
    ['| `src/a.js#other` | \u2014 |', {}],
    ['| `src/a.js:1-9` | \u2014 |', {}],
    ['| x | see |', {}],
    ['| x | [[doc/none]] |', {}],
  ];
  for (const [row] of cases) assert.strictEqual(run(t, { [MAP]: table(row), 'src/a.js': 'a\n' }).answer.ok, false, row);
});
