'use strict';

// How many files of a repo are reachable within three steps of the system index, and which are islands.
//
// The walk: the system index (step 0) -> pages it links (1) -> pages they link (2) -> files their rows list, or pages they link (3).
// Each link is resolved by the wikilink command (WIKILINK_BIN, or the local config's "wikilinkBin"). The counts are stored per repo in
// the state folder; a repo that could not be checked is stored as unchecked with the reason, never as 0 islands, and never over
// counts from an earlier check.
//
//   node src/wiki-index/reach.js [repo folder]     prints the counts; exit 1 while there are islands or it could not check

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { listFiles } = require('./files.js');
const { resolveHead, showFile } = require('./remote-head.js');
const { INDEX_DIR, namePart, pageSlug } = require('./plan.js');
const { listedPaths } = require('./render.js');
const { writeSystemIndex, systemIndexPath } = require('./system.js');
const state = require('./state.js');

const MAX_STEPS = 3;
const SYSTEM_PAGE = 'system-index.md';
const FEATURE_SLUG = 'doc/feature-status';
const reachFile = (env = process.env) => path.join(state.stateDir(env), 'reach.json');

// The doc links of a page; text in code spans and fenced blocks is not read, as the wikilink command does not read it.
function docLinks(text) {
  const bare = text.replace(/^(```|~~~)[\s\S]*?^\1.*$/gm, '').replace(/(`+)[\s\S]*?\1/g, '');
  return [...bare.matchAll(/\[\[(doc\/[^\]|#\r\n]+)[^\]\r\n]*\]\]/g)].map((m) => m[1].trim());
}

function wikilink(bin, args) {
  const done = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (done.error) throw new Error(`the wikilink command cannot run: ${done.error.message}`);
  try {
    return JSON.parse(String(done.stdout).trim());
  } catch {
    throw new Error(`the wikilink command gave no answer: ${String(done.stderr || done.stdout).trim().slice(0, 200)}`);
  }
}

// The folder the walk runs over: the system index, this repo's index pages, and an empty file for each other page under docs/ (so
// a hand-written link to one resolves and no other text is read). Built fresh each time.
function walkFolder(repoRoot, files, systemIndex, env, ref) {
  fs.mkdirSync(state.stateDir(env), { recursive: true });
  const root = fs.mkdtempSync(path.join(state.stateDir(env), 'walk-'));
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs);
  fs.copyFileSync(systemIndex, path.join(docs, SYSTEM_PAGE));
  for (const file of files) {
    if (!file.path.startsWith('docs/') || !file.path.endsWith('.md') || file.kind !== 'text') continue;
    const to = path.join(root, file.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    let text = '';
    if (file.folder === INDEX_DIR) {
      if (ref) text = showFile(repoRoot, ref, file.path) || '';
      else { try { text = fs.readFileSync(path.join(repoRoot, file.path), 'utf8'); } catch { /* gone from the checkout: an empty page */ } }
    }
    fs.writeFileSync(to, text);
  }
  // The feature status pages are local to the machine and linked from the system index: walked with it, never counted as repo files.
  const statusDir = path.join(state.stateDir(env), 'feature-status');
  for (const name of fs.existsSync(statusDir) ? fs.readdirSync(statusDir) : []) {
    if (/^feature-status(-\d+)?\.md$/.test(name)) fs.copyFileSync(path.join(statusDir, name), path.join(docs, name));
  }
  return { root, docs };
}

// The system index also links every other repo's page: from there only this repo's own map is walked or counted as broken.
function walk(bin, root, docs, ownSlug) {
  const registry = path.join(root, 'registry.txt');
  const roots = ['--root', `doc=${docs}`];
  const built = wikilink(bin, [...roots, '--out', registry, 'registry-build']);
  if (built.ok !== true) throw new Error(`the wikilink registry was not built: ${built.detail || built.error}`);
  const pages = new Set();
  const listed = [];
  const broken = new Set();
  const seen = new Set();
  let level = [path.join(docs, SYSTEM_PAGE)];
  for (let step = 0; step < MAX_STEPS && level.length; step += 1) {
    const next = [];
    for (const file of level) {
      const text = fs.readFileSync(file, 'utf8');
      // Rows of a page at this step are one step further on.
      listed.push(...listedPaths(text));
      for (const slug of docLinks(text)) {
        if (seen.has(slug) || (step === 0 && slug !== ownSlug && slug !== FEATURE_SLUG)) continue;
        const got = wikilink(bin, ['--registry', registry, ...roots, '--no-text', 'resolve', slug]);
        if (got.ok !== true) { broken.add(slug); continue; }
        seen.add(slug);
        pages.add(path.posix.join('docs', String(got.page).replace(/^doc\//, '')));
        next.push(path.join(docs, String(got.page).replace(/^doc\//, '')));
      }
    }
    level = next;
  }
  return { pages, listed, broken: [...broken].sort() };
}

function count(files, found) {
  const reached = new Set(found.pages);
  const folders = new Set();
  for (const entry of found.listed) {
    if (entry.endsWith('/')) folders.add(entry === './' ? '' : entry.slice(0, -1));
    else reached.add(entry);
  }
  const islandPaths = files.filter((f) => !reached.has(f.path) && !(f.kind !== 'text' && folders.has(f.folder))).map((f) => f.path).sort();
  return { files: files.length, reachable: files.length - islandPaths.length, islands: islandPaths.length, islandPaths };
}

const missingCount = (repoName, env) => Object.values(state.readJson(path.join(state.stateDir(env), repoName, 'descriptions.json'), {})).filter((v) => !v.line).length;

// `since` is when the repo's present condition began: unchecked, with islands or broken links, or clean.
const condition = (r) => (r.state !== 'checked' ? 'unchecked' : r.islands || r.brokenLinks.length || r.missingDescriptions ? 'open' : 'clean');

function store(repoName, record, env, now) {
  const all = state.readJson(reachFile(env), { repos: {} });
  const old = all.repos[repoName];
  // The earlier counts stay; the caller still gets 'unchecked' with the reason.
  if (record.state !== 'checked' && old && old.state === 'checked') return record;
  record.since = old && condition(old) === condition(record) ? old.since : now;
  all.repos[repoName] = record;
  state.writeJson(reachFile(env), all);
  return record;
}

// options: { env?, repoName?, now? } -> { state: 'checked', files, reachable, islands, islandPaths, brokenLinks, missingDescriptions,
// checkedAt, since } | { state: 'unchecked', reason, checkedAt, since }
function measureReach(repoRoot, options = {}) {
  const env = options.env || process.env;
  const now = (options.now || (() => new Date().toISOString()))();
  const repoName = namePart(options.repoName || '') || state.repoNameFor(repoRoot);
  let root = null;
  let record;
  try {
    const bin = state.wikilinkBin(env);
    if (!bin) throw new Error('the wikilink command is not set up: WIKILINK_BIN is not set');
    // The files and index pages are those of the remote's merged head of the base branch; a repo with no origin is read in place.
    const head = resolveHead(repoRoot, { fetch: options.fetch });
    if (head.kind === 'unreadable') throw new Error(head.reason);
    const ref = head.kind === 'ref' ? head.ref : '';
    const listed = listFiles(repoRoot, ref ? { ref } : {});
    if (!listed.ok) throw new Error(listed.reason);
    if (!fs.existsSync(systemIndexPath(env))) {
      const written = writeSystemIndex(undefined, { env, fetch: options.fetch });
      if (!written.ok) throw new Error(written.reason);
    }
    const made = walkFolder(repoRoot, listed.files, systemIndexPath(env), env, ref);
    root = made.root;
    const found = walk(bin, made.root, made.docs, pageSlug(repoName));
    record = { state: 'checked', ...count(listed.files, found), brokenLinks: found.broken, missingDescriptions: missingCount(repoName, env), checkedAt: now };
  } catch (e) {
    record = { state: 'unchecked', reason: String(e.message).slice(0, 300), checkedAt: now };
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
  return store(repoName, { repoRoot, ...record }, env, now);
}

module.exports = { measureReach, reachFile, docLinks };

if (require.main === module) {
  const out = measureReach(path.resolve(process.argv[2] || path.join(__dirname, '..', '..')));
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = out.state === 'checked' && out.islands === 0 ? 0 : 1;
}
