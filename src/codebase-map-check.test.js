'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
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

// A fake wikilink command that counts its starts in a file. registry-build writes one registry line per doc page, plus the extra raw
// lines (nothing at all when writeRegistry is false). resolve asks the doc page itself, as the real command answers a slug.
function countingWikilink(dir, options = {}) {
  const count = path.join(dir, 'starts.txt');
  const bin = path.join(dir, 'counting-wikilink');
  const source = [
    '#!/usr/bin/env node',
    `const fs = require('fs');`,
    `const path = require('path');`,
    `const COUNT = ${JSON.stringify(count)};`,
    `const EXTRA = ${JSON.stringify(options.extra || [])};`,
    `const WRITE = ${options.writeRegistry !== false};`,
    `const TAB = String.fromCharCode(9);`,
    `const args = process.argv.slice(2);`,
    `fs.appendFileSync(COUNT, 'start' + String.fromCharCode(10));`,
    `const value = (flag) => args[args.indexOf(flag) + 1];`,
    `const docs = value('--root').replace('doc=', '');`,
    `if (args.includes('registry-build')) {`,
    `  if (WRITE) {`,
    `    const lines = fs.readdirSync(docs).filter((f) => f.endsWith('.md')).map((f) => 'S' + TAB + 'doc/' + f.slice(0, -3) + TAB + f);`,
    `    fs.writeFileSync(value('--out'), [...lines, ...EXTRA].map((l) => l + String.fromCharCode(10)).join(''));`,
    `  }`,
    `  console.log(JSON.stringify({ ok: true }));`,
    `} else {`,
    `  const page = args[args.indexOf('resolve') + 1].slice(4) + '.md';`,
    `  const ok = fs.existsSync(path.join(docs, page));`,
    `  console.log(JSON.stringify(ok ? { ok: true, page: 'doc/' + page } : { ok: false, error: 'unknown-slug' }));`,
    `  process.exit(ok ? 0 : 1);`,
    `}`,
  ].join('\n') + '\n';
  fs.writeFileSync(bin, source, { mode: 0o755 });
  return { bin, count };
}

const starts = (count) => (fs.existsSync(count) ? fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length : 0);
const pages = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`docs/p${i}.md`, '# p\n']));
const goodRows = (n) => Array.from({ length: n }, (_, i) => `| r${i} | [[doc/p${i}]] |`);
function countedRepo(t, files, fake = {}) {
  const dir = tempDir(t, 'mapcheck-count');
  const repo = makeRepo(path.join(dir, 'sample'), files);
  const w = countingWikilink(dir, fake);
  const answer = checkCodebaseMap(repo, { env: {}, wikilinkBin: w.bin, skillsDir: '' });
  return { answer, starts: starts(w.count) };
}

test('a map of 50 good links starts the wikilink command once: its registry answers them', (t) => {
  const r = countedRepo(t, { [MAP]: table(goodRows(50).join('\n')), ...pages(50) });
  assert.strictEqual(r.answer.links.checked, true);
  assert.deepStrictEqual(r.answer.links.unresolved, []);
  assert.strictEqual(r.starts, 1);
});

test('one wrong link among 50 is asked of the command: one more start, and the unresolved text is unchanged', (t) => {
  const rows = [...goodRows(50), '| bad | [[doc/nope]] |'];
  const r = countedRepo(t, { [MAP]: table(rows.join('\n')), ...pages(50) });
  assert.deepStrictEqual(r.answer.links.unresolved, ['row "bad": [[doc/nope]] does not resolve (unknown-slug)']);
  assert.strictEqual(r.starts, 2);
});

test('a listed page whose file is missing is asked of the command: one start more', (t) => {
  const rows = [...goodRows(1), '| g | [[doc/ghost]] |'];
  const r = countedRepo(t, { [MAP]: table(rows.join('\n')), ...pages(1) }, { extra: ['S\tdoc/ghost\tghost.md'] });
  assert.deepStrictEqual(r.answer.links.unresolved, ['row "g": [[doc/ghost]] does not resolve (unknown-slug)']);
  assert.strictEqual(r.starts, 2);
});

test('an unreadable registry falls back to one start per link, plus registry-build', (t) => {
  const r = countedRepo(t, { [MAP]: table(goodRows(50).join('\n')), ...pages(50) }, { writeRegistry: false });
  assert.deepStrictEqual(r.answer.links.unresolved, []);
  assert.strictEqual(r.starts, 51);
});

test('a registry line of an unknown shape falls back to one start per link, plus registry-build', (t) => {
  const r = countedRepo(t, { [MAP]: table(goodRows(50).join('\n')), ...pages(50) }, { extra: ['garbage line'] });
  assert.deepStrictEqual(r.answer.links.unresolved, []);
  assert.strictEqual(r.starts, 51);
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

// A fake wikilink command: registry-build writes an empty registry; any other call prints `stdout` and exits with `status`.
function resolveAnswerWikilink(dir, stdout, status) {
  const bin = path.join(dir, 'resolve-answer-wikilink');
  const source = [
    '#!/usr/bin/env node',
    `const fs = require('fs');`,
    `const args = process.argv.slice(2);`,
    `if (args.includes('registry-build')) { fs.writeFileSync(args[args.indexOf('--out') + 1], ''); process.exit(0); }`,
    `process.stdout.write(${JSON.stringify(stdout)});`,
    `process.exitCode = ${status};`,
  ].join('\n') + '\n';
  fs.writeFileSync(bin, source, { mode: 0o755 });
  return bin;
}

function linksForResolveAnswer(t, stdout, status) {
  const dir = tempDir(t, 'mapcheck-resolve');
  const repo = makeRepo(path.join(dir, 'sample'), { [MAP]: table('| Thing | [[doc/x]] |') });
  const bin = resolveAnswerWikilink(dir, stdout, status);
  return checkCodebaseMap(repo, { env: {}, wikilinkBin: bin, skillsDir: '' }).links;
}

test('an unreadable resolve answer with exit 0 leaves the slug unresolved', (t) => {
  const links = linksForResolveAnswer(t, 'not json', 0);
  assert.strictEqual(links.checked, true);
  assert.strictEqual(links.unresolved.length, 1);
  assert.match(links.unresolved[0], /doc\/x/);
  assert.match(links.unresolved[0], /printed no readable answer/);
});

test('a resolve answer of ok true with exit 0 leaves no unresolved slug', (t) => {
  const links = linksForResolveAnswer(t, '{"ok":true}', 0);
  assert.strictEqual(links.checked, true);
  assert.deepStrictEqual(links.unresolved, []);
});

test('a resolve call that exits non-zero leaves the slug unresolved', (t) => {
  const links = linksForResolveAnswer(t, '', 1);
  assert.strictEqual(links.checked, true);
  assert.strictEqual(links.unresolved.length, 1);
  assert.match(links.unresolved[0], /doc\/x/);
});
