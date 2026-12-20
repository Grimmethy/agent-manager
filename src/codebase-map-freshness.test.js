'use strict';

// Cheap freshness guard for docs/agents/codebase-map.md (see that file's own header and
// AGENTS.md's "Codebase map" agent-skill entry): the map is hand-maintained and grows by
// agents adding a row whenever they had to hunt for a path it didn't have. Nothing else
// keeps it fresh, so this test catches the most common way that kind of doc rots -- a
// cited file gets renamed, moved, or deleted -- without attempting a full content-drift
// check (rejected for this doc: it maps prose concepts to paths, not a clean enumerable
// registry the way src/task-sources.js's own drift-scan.js PAIRS mechanism expects).
//
// Proves that each cited file exists, and that each #symbol anchor's symbol is still defined in its file (a definition-shaped
// match, not a full parse). Line ranges are checked by a counted, ratcheting test: every cited range whose end line runs past the end of its file is an overrun, and the test fails only when the count exceeds KNOWN_OVERRUN_CEILING (a ratchet to lower as the map worker fixes rows, never to raise). An exact line-number check would need
// updating every time an unrelated edit shifted a few lines, which is exactly the kind
// of maintenance burden this mechanism exists to avoid.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { execFileSync } = require('child_process');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..');
const DOC_PATH = path.join(REPO_ROOT, 'docs', 'agents', 'codebase-map.md');

// The doc's own stated shorthand (see its header): a bare `app.py` means
// python/dashboard/app.py, and a bare `*.js` filename with no directory means
// python/dashboard/static/js/<name>.js. Every other backtick-quoted path is already
// repo-root-relative in full.
function resolveShorthand(citedPath) {
  if (citedPath === 'app.py') return 'python/dashboard/app.py';
  if (/^[A-Za-z0-9_-]+\.js$/.test(citedPath)) return path.posix.join('python/dashboard/static/js', citedPath);
  return citedPath;
}

// Extracts every backtick-quoted, extensioned, path-shaped token from the doc. Requires
// a recognized extension so a function-call snippet like `renderBranchesTab()` (no
// extension) or the header's own `<name>.js` placeholder (angle brackets excluded by the
// character class) never matches -- the doc's table format deliberately keeps file
// citations free of trailing `()` for exactly this reason.
// A cited path that does not exist is a stale row, EXCEPT a host-local file that git ignores (the map says so for plugins.json): it
// exists in the live checkout but never in a clean clone or worktree, so demanding it would make this test red in every automated
// context. Only a path git itself reports as ignored is skipped; if git is unavailable nothing is skipped.
function isGitIgnored(relPath) {
  try {
    execFileSync('git', ['-C', REPO_ROOT, 'check-ignore', '-q', relPath], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

function findMissingCitations(cited, { exists, ignored }) {
  const missing = [];
  for (const citedPath of cited) {
    const resolved = resolveShorthand(citedPath);
    if (exists(resolved) || ignored(resolved)) continue;
    missing.push(`${citedPath} -> ${resolved}`);
  }
  return missing;
}

// A citation may carry an optional anchor after the range: `path:start-end#symbol` or `path#symbol`, where symbol is a function or
// class name or a dotted `Class.method` (see the map's "Anchors" paragraph). The suffix MUST be accepted here: the pattern below
// matches the whole backtick span, so without it an anchored citation would not fail this test, it would silently not match and its
// file would stop being checked at all.
function extractCitedPaths(markdown) {
  const backtickSpans = markdown.match(/`[^`]+`/g) || [];
  const paths = new Set();
  for (const span of backtickSpans) {
    const content = span.slice(1, -1);
    const m = content.match(/^([A-Za-z0-9_./-]+\.(?:js|py|md|json))(?::[\d,\s-]+)?(?:#[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)?$/);
    if (m) paths.add(m[1]);
  }
  return [...paths];
}

// Same backtick scan as extractCitedPaths, but keeps the #symbol anchor. Only spans that carry an anchor are returned.
function extractCitedAnchors(markdown) {
  const backtickSpans = markdown.match(/`[^`]+`/g) || [];
  const anchors = new Map();
  for (const span of backtickSpans) {
    const content = span.slice(1, -1);
    const m = content.match(/^([A-Za-z0-9_./-]+\.(?:js|py|md|json))(?::[\d,\s-]+)?#([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)$/);
    if (m) anchors.set(`${m[1]}#${m[2]}`, { path: m[1], symbol: m[2] });
  }
  return [...anchors.values()];
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Definition-shaped match, not a full parse: `function NAME`, `class NAME`, `def NAME`, `const|let|var NAME`, or `NAME(`/`NAME =`/`NAME:`
// (method or property definitions).
function definesSymbol(source, name) {
  const n = escapeRegex(name);
  return new RegExp(`(?:function|class|def|const|let|var)\\s+${n}\\b|\\b${n}\\s*[(=:]`).test(source);
}

// Returns drifted anchor rows. A dotted Class.method needs both segments. Ignored (host-local) paths and unreadable files are skipped
// here; the existence test already reports a missing file.
function findDriftedSymbols(anchors, { read, ignored }) {
  const drifted = [];
  for (const { path: citedPath, symbol } of anchors) {
    const resolved = resolveShorthand(citedPath);
    if (ignored(resolved)) continue;
    const source = read(resolved);
    if (source == null) continue;
    const ok = symbol.split('.').every((seg) => definesSymbol(source, seg));
    if (!ok) drifted.push(`${citedPath}#${symbol} -> ${resolved}`);
  }
  return drifted;
}

// Ratchet: the number of cited line ranges (one per citation, so a range cited in two rows counts twice) that run past the end of their file, as measured on master by this check. Lower it as the map worker fixes rows; never raise it. Measured figure is 18 (the task's 14 was stale).
const KNOWN_OVERRUN_CEILING = 18;

// Every path:start-end span in the doc (including the multi-range form path:5, 9-12 and anchored path:start-end#symbol spans) as { path, start, end }.
// A single-line citation path:N yields start === end.
function extractCitedRanges(markdown) {
  const backtickSpans = markdown.match(/`[^`]+`/g) || [];
  const ranges = [];
  for (const span of backtickSpans) {
    const content = span.slice(1, -1);
    const m = content.match(/^([A-Za-z0-9_./-]+\.(?:js|py|md|json)):([\d,\s-]+?)(?:#[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)?$/);
    if (!m) continue;
    for (const part of m[2].split(',')) {
      const r = part.trim().match(/^(\d+)(?:-(\d+))?$/);
      if (!r) continue;
      const start = Number(r[1]);
      const end = r[2] === undefined ? start : Number(r[2]);
      ranges.push({ path: m[1], start, end });
    }
  }
  return ranges;
}

// Reports every cited range whose end line is past the number of lines in its resolved file. Ignored (host-local) and unreadable files are skipped.
function findOverrunRanges(ranges, { read, ignored }) {
  const overruns = [];
  for (const range of ranges) {
    const resolved = resolveShorthand(range.path);
    if (ignored(resolved)) continue;
    const source = read(resolved);
    if (source == null) continue;
    const lines = source.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    if (range.end > lines.length) {
      overruns.push(`${range.path}:${range.start}-${range.end} -> ${resolved} (file has ${lines.length} lines)`);
    }
  }
  return overruns;
}

// Counted, ratcheting check: fails only above KNOWN_OVERRUN_CEILING and prints every overrun.
test('cited line ranges past the end of their file stay within KNOWN_OVERRUN_CEILING', () => {
  const markdown = fs.readFileSync(DOC_PATH, 'utf8');
  const ranges = extractCitedRanges(markdown);
  assert.ok(ranges.length > 10, `expected to extract a substantial number of cited ranges, got ${ranges.length} -- extraction regex may be broken`);

  const read = (rel) => { try { return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'); } catch { return null; } };
  const overruns = findOverrunRanges(ranges, { read, ignored: isGitIgnored });
  const list = overruns.join('\n');
  assert.ok(overruns.length <= KNOWN_OVERRUN_CEILING, `${overruns.length} cited line range(s) run past the end of their file, above KNOWN_OVERRUN_CEILING=${KNOWN_OVERRUN_CEILING} -- fix the rows, then lower the ceiling:\n${list}`);
  if (overruns.length > 0) console.warn(`codebase-map.md: ${overruns.length} cited line range(s) run past the end of their file (within KNOWN_OVERRUN_CEILING=${KNOWN_OVERRUN_CEILING}):\n${list}`);
});

test('findOverrunRanges passes an in-range citation and reports an overrun with its cited and resolved paths', () => {
  const files = { 'src/ok.js': 'a\nb\nc\n', 'src/short.js': 'x\ny\n' };
  const read = (rel) => files[rel] ?? null;
  const ignored = () => false;
  assert.deepEqual(findOverrunRanges([{ path: 'src/ok.js', start: 1, end: 3 }], { read, ignored }), []);
  assert.deepEqual(findOverrunRanges([{ path: 'src/short.js', start: 1, end: 5 }], { read, ignored }),
    ['src/short.js:1-5 -> src/short.js (file has 2 lines)']);
});

test('extractCitedRanges keeps single, multi-range and anchored spans, and findOverrunRanges checks each range', () => {
  assert.deepEqual(extractCitedRanges('`src/a.js:7` `src/b.js:10-20#foo`'),
    [{ path: 'src/a.js', start: 7, end: 7 }, { path: 'src/b.js', start: 10, end: 20 }]);
  const multi = extractCitedRanges('see `app.py:5, 9-12`');
  assert.deepEqual(multi, [{ path: 'app.py', start: 5, end: 5 }, { path: 'app.py', start: 9, end: 12 }]);
  const overruns = findOverrunRanges(multi, { read: () => 'l\n'.repeat(10), ignored: () => false });
  assert.equal(overruns.length, 1);
  assert.match(overruns[0], /^app\.py:9-12 -> python\/dashboard\/app\.py/);
});

test('findOverrunRanges skips an ignored or unreadable path even when its range would overrun', () => {
  let readCalls = 0;
  const read = () => { readCalls += 1; return 'a\n'; };
  assert.deepEqual(findOverrunRanges([{ path: 'plugins.json', start: 1, end: 99 }], { read, ignored: () => true }), []);
  assert.equal(readCalls, 0);
  assert.deepEqual(findOverrunRanges([{ path: 'src/gone.js', start: 1, end: 99 }], { read: () => null, ignored: () => false }), []);
});

test('every file path cited in docs/agents/codebase-map.md still exists', () => {
  const markdown = fs.readFileSync(DOC_PATH, 'utf8');
  const cited = extractCitedPaths(markdown);
  assert.ok(cited.length > 10, `expected to extract a substantial number of cited paths, got ${cited.length} -- extraction regex may be broken`);

  const missing = findMissingCitations(cited, { exists: (rel) => fs.existsSync(path.join(REPO_ROOT, rel)), ignored: isGitIgnored });
  assert.deepEqual(missing, [], `codebase-map.md cites path(s) that no longer exist -- fix or remove the row:\n${missing.join('\n')}`);
});

test('resolveShorthand expands the two documented shorthand rules', () => {
  assert.equal(resolveShorthand('app.py'), 'python/dashboard/app.py');
  assert.equal(resolveShorthand('core-ui.js'), 'python/dashboard/static/js/core-ui.js');
  assert.equal(resolveShorthand('src/task-sources.js'), 'src/task-sources.js');
  assert.equal(resolveShorthand('docs/PLUGIN_API.md'), 'docs/PLUGIN_API.md');
});

test('extractCitedPaths ignores function-call snippets and the header placeholder', () => {
  const fake = [
    'See `renderBranchesTab()` (L1) and `renderBranchDetailModal()` (L156).',
    'a bare `*.js` filename means `python/dashboard/static/js/<name>.js`.',
    'A real path: `src/task-log-store.js` and `app.py:6276-6679`.',
  ].join('\n');
  const found = extractCitedPaths(fake);
  assert.deepEqual(found.sort(), ['app.py', 'src/task-log-store.js'].sort());
});

test('extractCitedPaths yields the path for path, path:range, path#symbol and path:range#symbol citations (including Class.method)', () => {
  const fake = [
    'plain `src/a.js`, ranged `src/b.js:10-20`, multi-range `app.py:5, 9-12`,',
    'anchored `src/c.js#registerThing`, ranged and anchored `python/dashboard/routes/x.py:394-416#api_thing`,',
    'a method anchor `src/d.js#Widget.render` and a dollar name `src/e.js#$helper`.',
  ].join('\n');
  assert.deepEqual(extractCitedPaths(fake).sort(),
    ['app.py', 'python/dashboard/routes/x.py', 'src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js'].sort());
});

test('extractCitedPaths ignores malformed anchors, like any other span that is not a citation', () => {
  const fake = ['`src/a.js#`', '`src/a.js#1abc`', '`src/a.js#a b`', '`src/a.js#a-b`', '`src/a.js#.x`', '`src/a.js#x.`', '`src/a.js##x`', '`src/a.js#x#y`'].join(' ');
  assert.deepEqual(extractCitedPaths(fake), []);
});

test('an anchored citation of a MISSING file is still reported by the existence check', () => {
  const fake = 'Row: `src/definitely-not-a-real-file.js:1-9#someFunction` and a real one `src/codebase-map-freshness.test.js#extractCitedPaths`.';
  const cited = extractCitedPaths(fake);
  assert.deepEqual(cited.sort(), ['src/codebase-map-freshness.test.js', 'src/definitely-not-a-real-file.js']);
  const missing = findMissingCitations(cited, { exists: (rel) => fs.existsSync(path.join(__dirname, '..', rel)), ignored: () => false });
  assert.deepEqual(missing, ['src/definitely-not-a-real-file.js -> src/definitely-not-a-real-file.js']);
});

test('findMissingCitations skips a missing path only when it is git-ignored (host-local), and reports every other missing path', () => {
  const exists = (rel) => rel === 'src/real.js';
  const ignored = (rel) => rel === 'plugins.json';
  assert.deepEqual(findMissingCitations(['src/real.js', 'plugins.json'], { exists, ignored }), []);
  assert.deepEqual(findMissingCitations(['src/real.js', 'plugins.json', 'src/gone.js', 'other.json'], { exists, ignored }),
    ['src/gone.js -> src/gone.js', 'other.json -> other.json']);
  assert.deepEqual(findMissingCitations(['review-task.js'], { exists, ignored }), ['review-task.js -> python/dashboard/static/js/review-task.js'],
    'a bare name still resolves through the documented shorthand, so a wrong bare citation is reported');
});

test('every #symbol anchor cited in docs/agents/codebase-map.md still appears in its file', () => {
  const markdown = fs.readFileSync(DOC_PATH, 'utf8');
  const anchors = extractCitedAnchors(markdown);
  const read = (rel) => { try { return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'); } catch { return null; } };
  const drifted = findDriftedSymbols(anchors, { read, ignored: isGitIgnored });
  assert.deepEqual(drifted, [], `codebase-map.md has #symbol anchor(s) whose symbol is no longer defined in the cited file -- fix the symbol name or move the range:\n${drifted.join('\n')}`);
});

test('findDriftedSymbols reports only symbols that are not defined in the cited file', () => {
  const sources = { 'src/a.js': 'function foo(x) { return x; }\nclass Cls {\n  meth() {}\n}\n' };
  const read = (rel) => sources[rel] ?? null;
  const ignored = () => false;
  assert.deepEqual(findDriftedSymbols([{ path: 'src/a.js', symbol: 'foo' }], { read, ignored }), []);
  assert.deepEqual(findDriftedSymbols([{ path: 'src/a.js', symbol: 'gone' }], { read, ignored }), ['src/a.js#gone -> src/a.js']);
  assert.deepEqual(findDriftedSymbols([{ path: 'src/a.js', symbol: 'Cls.meth' }], { read, ignored }), []);
  assert.deepEqual(findDriftedSymbols([{ path: 'src/a.js', symbol: 'Cls.missing' }], { read, ignored }), ['src/a.js#Cls.missing -> src/a.js']);
  assert.deepEqual(findDriftedSymbols([{ path: 'src/a.js', symbol: 'gone' }], { read, ignored: () => true }), []);
  assert.deepEqual(findDriftedSymbols([{ path: 'src/unreadable.js', symbol: 'foo' }], { read, ignored }), []);
});

test('isGitIgnored is true for the real host-local plugins.json and false for a tracked file', () => {
  assert.equal(isGitIgnored('plugins.json'), true);
  assert.equal(isGitIgnored('docs/agents/codebase-map.md'), false);
});

// ---- Context column: slugs only, and each one resolves to exactly one page (FF-8 of context-system-core) ----

const SLUG_LINK = /^\[\[((?:skill|ff|mem|doc|vault)\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)*)\]\]$/;

// Every data row of every table that has a `Context` header: { label, cell, slugs, bad }. `bad` lists the parts of the cell that are not a plain [[slug]] link.
function extractContextRows(markdown) {
  const rows = [];
  let fromEnd = -1; // the Context column's place counted from the END of the row, so a stray `|` inside a cell does not move it
  for (const line of markdown.split('\n')) {
    if (!/^\s*\|/.test(line)) { fromEnd = -1; continue; }
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length && cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
    const at = cells.indexOf('Context');
    if (at >= 0) { fromEnd = cells.length - 1 - at; continue; }
    if (fromEnd < 0 || fromEnd >= cells.length) continue;
    const cell = cells[cells.length - 1 - fromEnd];
    const parts = cell === '\u2014' || cell === '' ? [] : cell.split(/\s+/);
    const slugs = [];
    const bad = [];
    for (const part of parts) {
      const m = part.match(SLUG_LINK);
      if (m) slugs.push(m[1]); else bad.push(part);
    }
    rows.push({ label: cells[0].replace(/`/g, ''), cell, slugs, bad });
  }
  return rows;
}

// Pure: `resolve(slug)` answers { ok, error }. Returns one line per slug that does not resolve, naming the row.
function findUnresolvedContext(rows, resolve) {
  const out = [];
  for (const r of rows) {
    for (const slug of r.slugs) {
      const a = resolve(slug);
      if (!a.ok) out.push(`row "${r.label}": [[${slug}]] does not resolve (${a.error})`);
    }
  }
  return out;
}

test('extractContextRows reads the Context column of each table, slugs only', () => {
  const md = ['| Tab | Note | Context |', '|---|---|---|', '| A | x | [[doc/a]] [[skill/b/c]] |', '| B | y | \u2014 |', '| C | z | see [[doc/a]] and Doc/A |', '', '| Other | Note |', '|---|---|', '| D | not a context table |'].join('\n');
  const rows = extractContextRows(md);
  assert.deepEqual(rows.map((r) => [r.label, r.slugs, r.bad]), [['A', ['doc/a', 'skill/b/c'], []], ['B', [], []], ['C', ['doc/a'], ['see', 'and', 'Doc/A']]]);
});

test('extractContextRows refuses a slug with no kind, an unknown kind, capitals, a title part or text around the link', () => {
  const md = ['| Row | Context |', '|---|---|', '| a | [[nokind]] |', '| b | [[wiki/x]] |', '| c | [[doc/Upper]] |', '| d | [[doc/x|Title]] |', '| e | [[doc/x#head]] |', '| f | [[doc/x]], |'].join('\n');
  for (const r of extractContextRows(md)) assert.ok(r.bad.length > 0, r.label);
});

test('findUnresolvedContext names the row and the slug of each link that does not resolve', () => {
  const rows = [{ label: 'A', slugs: ['doc/a', 'doc/gone'], bad: [] }, { label: 'B', slugs: ['doc/gone'], bad: [] }];
  const out = findUnresolvedContext(rows, (s) => (s === 'doc/gone' ? { ok: false, error: 'unknown-slug' } : { ok: true }));
  assert.deepEqual(out, ['row "A": [[doc/gone]] does not resolve (unknown-slug)', 'row "B": [[doc/gone]] does not resolve (unknown-slug)']);
});

test('the Context column of docs/agents/codebase-map.md holds only well formed [[slug]] links, and every table row has the cell', () => {
  const markdown = fs.readFileSync(DOC_PATH, 'utf8');
  const rows = extractContextRows(markdown);
  assert.ok(rows.length >= 20, `expected the Context column on the map's table rows, got ${rows.length} -- the header or the parser changed`);
  const bad = rows.filter((r) => r.bad.length).map((r) => `row "${r.label}": not a plain [[slug]]: ${r.bad.join(' ')}`);
  assert.deepEqual(bad, [], 'Context cells hold [[slug]] links only:\n' + bad.join('\n'));
});

// Resolves through the one resolver: build a registry from the repo's docs and the skills folder, then ask it. Runs only where WIKILINK_BIN is set.
const resolverMissing = !process.env.WIKILINK_BIN ? 'WIKILINK_BIN is not set (path of the built wikilink command), so the resolver cannot be run here'
  : !fs.existsSync(process.env.WIKILINK_BIN) ? `WIKILINK_BIN names no file (${process.env.WIKILINK_BIN}), so the resolver cannot be run here: build the wikilink command`
    : false;

test('every slug in the Context column resolves to exactly one page', { skip: resolverMissing }, () => {
  const { spawnSync } = require('child_process');
  const os = require('os');
  const bin = process.env.WIKILINK_BIN;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'map-context-'));
  try {
    const roots = ['--root', `doc=${path.join(REPO_ROOT, 'docs')}`];
    if (process.env.WIKILINK_SKILLS_DIR) roots.push('--root', `skill=${process.env.WIKILINK_SKILLS_DIR}`);
    const reg = path.join(tmp, 'registry.txt');
    const built = spawnSync(bin, [...roots, '--out', reg, 'registry-build'], { encoding: 'utf8' });
    assert.equal(built.status, 0, 'registry-build failed: ' + built.stdout + built.stderr);
    const resolve = (slug) => {
      const r = spawnSync(bin, ['--registry', reg, ...roots, '--no-text', 'resolve', slug], { encoding: 'utf8' });
      let j = {};
      try { j = JSON.parse(r.stdout); } catch { /* an unreadable answer is a failure below */ }
      return r.status === 0 && j.ok !== false ? { ok: true } : { ok: false, error: j.error || r.stderr.trim() || 'no answer' };
    };
    const problems = findUnresolvedContext(extractContextRows(fs.readFileSync(DOC_PATH, 'utf8')), resolve);
    assert.deepEqual(problems, [], 'Context slugs that do not resolve to a page:\n' + problems.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
