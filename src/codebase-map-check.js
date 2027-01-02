'use strict';

// Is a repo's codebase map (docs/agents/codebase-map.md) still true? Cited files exist, cited line ranges fit their file, #symbol
// anchors name something the file defines, and the Context column holds only [[slug]] links that resolve to a page. One definition
// of a fresh map, for any repo: src/codebase-map-freshness.test.js and src/wiki-index/map-status.js both use it.
//
//   node src/codebase-map-check.js [repo folder]     prints the answer; exit 1 while something is wrong or links were not checked
//
// Shorthand for cited paths comes from options.shorthand ([{ match: regex text, path: replacement }]), else from the repo's own
// docs/agents/codebase-map-shorthand.json when it has one.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { wikilinkBin } = require('./wiki-index/state.js');

const MAP_REL = 'docs/agents/codebase-map.md';
const SHORTHAND_REL = 'docs/agents/codebase-map-shorthand.json';
const CITED_EXTENSIONS = ['js', 'py', 'md', 'json'];
const SYMBOL = '#[A-Za-z_$][A-Za-z0-9_$]*(?:\\.[A-Za-z_$][A-Za-z0-9_$]*)*';
const SLUG_LINK = /^\[\[((?:skill|ff|mem|doc|vault)\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)*)\]\]$/;

const citedFile = (extensions) => `[A-Za-z0-9_./-]+\\.(?:${extensions.join('|')})`;
const spans = (markdown) => (markdown.match(/`[^`]+`/g) || []).map((s) => s.slice(1, -1));

function resolveShorthand(citedPath, rules = []) {
  for (const rule of rules) {
    const re = new RegExp(rule.match);
    if (re.test(citedPath)) return citedPath.replace(re, rule.path);
  }
  return citedPath;
}

// -> { rules } | { rules: [], reason } when the repo's rules file is there and cannot be used.
function loadShorthand(repoRoot) {
  try {
    const rules = JSON.parse(fs.readFileSync(path.join(repoRoot, SHORTHAND_REL), 'utf8'));
    if (!Array.isArray(rules) || !rules.every((r) => r && typeof r.match === 'string' && typeof r.path === 'string')) throw new Error('it is not a list of { match, path }');
    rules.forEach((r) => new RegExp(r.match));
    return { rules };
  } catch (e) {
    return e.code === 'ENOENT' ? { rules: [] } : { rules: [], reason: `${SHORTHAND_REL} cannot be used: ${e.message}` };
  }
}

// Every backtick-quoted, extensioned, path-shaped token, with or without a line range and a #symbol anchor.
function extractCitedPaths(markdown, extensions = CITED_EXTENSIONS) {
  const re = new RegExp(`^(${citedFile(extensions)})(?::[\\d,\\s-]+)?(?:${SYMBOL})?$`);
  return [...new Set(spans(markdown).map((s) => re.exec(s)).filter(Boolean).map((m) => m[1]))];
}

// Same scan, only the spans that carry a #symbol anchor.
function extractCitedAnchors(markdown, extensions = CITED_EXTENSIONS) {
  const re = new RegExp(`^(${citedFile(extensions)})(?::[\\d,\\s-]+)?(${SYMBOL})$`);
  const anchors = new Map();
  for (const span of spans(markdown)) {
    const m = re.exec(span);
    if (m) anchors.set(`${m[1]}${m[2]}`, { path: m[1], symbol: m[2].slice(1) });
  }
  return [...anchors.values()];
}

// Every path:start-end span (including path:5, 9-12) as { path, start, end }. path:N gives start === end.
function extractCitedRanges(markdown, extensions = CITED_EXTENSIONS) {
  const re = new RegExp(`^(${citedFile(extensions)}):([\\d,\\s-]+?)(?:${SYMBOL})?$`);
  const ranges = [];
  for (const span of spans(markdown)) {
    const m = re.exec(span);
    if (!m) continue;
    for (const part of m[2].split(',')) {
      const r = part.trim().match(/^(\d+)(?:-(\d+))?$/);
      if (!r) continue;
      const start = Number(r[1]);
      ranges.push({ path: m[1], start, end: r[2] === undefined ? start : Number(r[2]) });
    }
  }
  return ranges;
}

// A path that git itself reports as ignored is host-local: it is in the live checkout and never in a clean one.
function isGitIgnored(repoRoot, relPath) {
  try {
    execFileSync('git', ['-C', repoRoot, 'check-ignore', '-q', relPath], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

// deps of the three findings: { exists?, read?, ignored, resolve? }. resolve turns a cited path into a repo path.
function findMissingCitations(cited, { exists, ignored, resolve = (p) => p }) {
  const missing = [];
  for (const citedPath of cited) {
    const resolved = resolve(citedPath);
    if (exists(resolved) || ignored(resolved)) continue;
    missing.push(`${citedPath} -> ${resolved}`);
  }
  return missing;
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Definition-shaped match, not a full parse: `function NAME`, `class NAME`, `def NAME`, `const|let|var NAME`, `NAME(`, `NAME =`, `NAME:`.
function definesSymbol(source, name) {
  const n = escapeRegex(name);
  return new RegExp(`(?:function|class|def|const|let|var)\\s+${n}\\b|\\b${n}\\s*[(=:]`).test(source);
}

// A dotted Class.method needs both segments. Unreadable files are skipped here: the existence check reports them.
function findDriftedSymbols(anchors, { read, ignored, resolve = (p) => p }) {
  const drifted = [];
  for (const { path: citedPath, symbol } of anchors) {
    const resolved = resolve(citedPath);
    if (ignored(resolved)) continue;
    const source = read(resolved);
    if (source == null) continue;
    if (!symbol.split('.').every((seg) => definesSymbol(source, seg))) drifted.push(`${citedPath}#${symbol} -> ${resolved}`);
  }
  return drifted;
}

function findOverrunRanges(ranges, { read, ignored, resolve = (p) => p }) {
  const overruns = [];
  for (const range of ranges) {
    const resolved = resolve(range.path);
    if (ignored(resolved)) continue;
    const source = read(resolved);
    if (source == null) continue;
    const lines = source.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    if (range.end > lines.length) overruns.push(`${range.path}:${range.start}-${range.end} -> ${resolved} (file has ${lines.length} lines)`);
  }
  return overruns;
}

// Every data row of every table that has a `Context` header: { label, cell, slugs, bad }. `bad` lists what is not a plain [[slug]].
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

// Pure: `resolve(slug)` answers { ok, error }. One line per slug that does not resolve, naming the row.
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

// The registry file, read once: the slugs whose one `S<tab><slug><tab><page>` line names a page under the root of its kind (doc or skill),
// the page relative to that root. Any other slug is left out and is asked of the program. An unreadable file or a line of another shape
// leaves the set empty, so every slug is asked.
function fastRegistry(regFile, roots) {
  const known = new Set();
  let text;
  try { text = fs.readFileSync(regFile, 'utf8'); } catch { return known; }
  const pagesOf = new Map();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const f = line.split('\t');
    if (f.length !== 3 || f[0] !== 'S') return new Set();
    pagesOf.set(f[1], [...(pagesOf.get(f[1]) || []), f[2]]);
  }
  for (const [slug, pages] of pagesOf) {
    const kind = slug.split('/')[0];
    const root = Object.prototype.hasOwnProperty.call(roots, kind) ? roots[kind] : null;
    if (root && pages.length === 1 && fs.existsSync(path.join(root, pages[0]))) known.add(slug);
  }
  return known;
}

// The slugs the registry answers for itself, read once. A slug counts when it has exactly one registry line, its page is named under
// the slug's own kind (doc or skill) and that page's file is there under that kind's root. Any other slug is left to the program. A
// registry that cannot be read, or has a line of an unknown shape, leaves every slug to the program.
function pagesOfRegistry(reg, roots) {
  const found = new Set();
  let lines;
  try { lines = fs.readFileSync(reg, 'utf8').split('\n'); } catch { return found; }
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const pagesOf = new Map();
  for (const line of lines) {
    const f = line.split('\t');
    if (f.length !== 3 || f[0] !== 'S' || !f[1] || !f[2]) return new Set();
    pagesOf.set(f[1], [...(pagesOf.get(f[1]) || []), f[2]]);
  }
  for (const [slug, pages] of pagesOf) {
    const kind = slug.split('/')[0];
    if (pages.length !== 1 || (kind !== 'doc' && kind !== 'skill') || !roots[kind]) continue;
    const page = pages[0];
    if (!page.startsWith(kind + '/')) continue;
    const rel = page.slice(kind.length + 1);
    if (!rel || path.isAbsolute(rel) || rel.split('/').includes('..')) continue;
    if (fs.existsSync(path.join(roots[kind], rel))) found.add(slug);
  }
  return found;
}

// Asks the wikilink command about every Context slug, over the repo's docs/ and the skills folder. -> { checked, reason?, unresolved }
function checkLinks(repoRoot, rows, { bin, skillsDir }) {
  const skip = (reason) => ({ checked: false, reason, unresolved: [] });
  if (!rows.some((r) => r.slugs.length)) return { checked: true, unresolved: [] };
  if (!bin) return skip('the wikilink command is not set up: WIKILINK_BIN is not set');
  if (!fs.existsSync(bin)) return skip(`the wikilink command is missing: no file at ${bin}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'map-check-'));
  try {
    const roots = ['--root', `doc=${path.join(repoRoot, 'docs')}`];
    if (skillsDir && fs.existsSync(skillsDir)) roots.push('--root', `skill=${skillsDir}`);
    const reg = path.join(tmp, 'registry.txt');
    const built = spawnSync(bin, [...roots, '--out', reg, 'registry-build'], { encoding: 'utf8' });
    if (built.status !== 0) return skip(`registry-build failed: ${String((built.error && built.error.message) || `${built.stdout}${built.stderr}`).trim().slice(0, 300)}`);
    const known = fastRegistry(reg, { doc: path.join(repoRoot, 'docs'), skill: skillsDir && fs.existsSync(skillsDir) ? skillsDir : null });
    const fast = pagesOfRegistry(reg, { doc: path.join(repoRoot, 'docs'), skill: skillsDir && fs.existsSync(skillsDir) ? skillsDir : null });
    const resolve = (slug) => {
      if (fast.has(slug)) return { ok: true };
      if (known.has(slug)) return { ok: true };
      const r = spawnSync(bin, ['--registry', reg, ...roots, '--no-text', 'resolve', slug], { encoding: 'utf8' });
      let j = null;
      try { j = JSON.parse(r.stdout); } catch { /* an unreadable answer is a failure below */ }
      const readable = j !== null && typeof j === 'object';
      if (r.status === 0 && readable && j.ok !== false) return { ok: true };
      if (r.status === 0 && !readable) return { ok: false, error: 'the wikilink command printed no readable answer' };
      return { ok: false, error: (readable && j.error) || String(r.stderr || '').trim() || 'no answer' };
    };
    return { checked: true, unresolved: findUnresolvedContext(rows, resolve) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// options: { env?, shorthand?, extensions?, wikilinkBin?, skillsDir?, ignoreRoot? (the checkout whose .gitignore says what is host-local, when repoRoot is a clean export) }
// -> { ok, map: 'present' | 'missing' | 'unreadable', reason?, missing, drifted, overruns, links: { checked, reason?, malformed, unresolved } }
function checkCodebaseMap(repoRoot, options = {}) {
  const env = options.env || process.env;
  const empty = { missing: [], drifted: [], overruns: [], links: { checked: false, malformed: [], unresolved: [] } };
  let markdown;
  try {
    markdown = fs.readFileSync(path.join(repoRoot, MAP_REL), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { ok: false, map: 'missing', ...empty };
    return { ok: false, map: 'unreadable', reason: `${MAP_REL} cannot be read: ${e.message}`, ...empty };
  }
  const shorthand = options.shorthand ? { rules: options.shorthand } : loadShorthand(repoRoot);
  const extensions = options.extensions || CITED_EXTENSIONS;
  const deps = {
    exists: (rel) => fs.existsSync(path.join(repoRoot, rel)),
    read: (rel) => { try { return fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { return null; } },
    ignored: (rel) => isGitIgnored(options.ignoreRoot || repoRoot, rel),
    resolve: (cited) => resolveShorthand(cited, shorthand.rules),
  };
  const missing = findMissingCitations(extractCitedPaths(markdown, extensions), deps);
  const drifted = findDriftedSymbols(extractCitedAnchors(markdown, extensions), deps);
  const overruns = findOverrunRanges(extractCitedRanges(markdown, extensions), deps);
  const rows = extractContextRows(markdown);
  const malformed = rows.filter((r) => r.bad.length).map((r) => `row "${r.label}": not a plain [[slug]]: ${r.bad.join(' ')}`);
  const skillsDir = options.skillsDir !== undefined ? options.skillsDir : env.WIKILINK_SKILLS_DIR || path.join(os.homedir(), '.claude', 'skills');
  const bin = options.wikilinkBin !== undefined ? options.wikilinkBin : wikilinkBin(env);
  const links = { malformed, ...checkLinks(repoRoot, rows, { bin, skillsDir }) };
  const out = { ok: !missing.length && !drifted.length && !overruns.length && !malformed.length && !links.unresolved.length, map: 'present', missing, drifted, overruns, links };
  if (shorthand.reason) return { ...out, ok: false, reason: shorthand.reason };
  return out;
}

module.exports = {
  checkCodebaseMap, resolveShorthand, loadShorthand, extractCitedPaths, extractCitedAnchors, extractCitedRanges, isGitIgnored,
  findMissingCitations, findDriftedSymbols, findOverrunRanges, extractContextRows, findUnresolvedContext, MAP_REL, SHORTHAND_REL,
};

if (require.main === module) {
  const out = checkCodebaseMap(path.resolve(process.argv[2] || path.join(__dirname, '..')));
  process.stdout.write(`${JSON.stringify(out, null, 1)}\n`);
  process.exitCode = out.ok && out.links.checked ? 0 : 1;
}
