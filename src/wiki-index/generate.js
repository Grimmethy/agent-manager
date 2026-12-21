'use strict';

// The index pages of one repo: list, plan, describe, render (src/wiki-index/{files,plan,describe,render}.js).
//
// Nothing is written into the repo here: the pages are built in the state folder, and src/wiki-index/publish.js sends them to main.
// WIKI_INDEX=off builds nothing and leaves the pages as they are. No page is ever deleted.
//
//   node src/wiki-index/generate.js [repo folder]     prints the changed pages

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { listFiles } = require('./files.js');
const { planPages, namePart } = require('./plan.js');
const { describeFiles } = require('./describe.js');
const { renderPage, oneLine } = require('./render.js');
const { privacyHits } = require('./privacy.js');
const state = require('./state.js');
const { resolveHead } = require('./remote-head.js');

const git = (repoRoot, args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// The ref the hand-written parts are read from: the remote default branch when there is one (the live checkout may lag), else HEAD.
function baseRef(repoRoot) {
  const head = git(repoRoot, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  const candidates = [head.status === 0 ? head.stdout.trim() : '', 'refs/remotes/origin/main', 'refs/remotes/origin/master'];
  return candidates.find((ref) => ref && git(repoRoot, ['rev-parse', '--verify', '-q', ref]).status === 0) || 'HEAD';
}

// -> the committed text of a page, or '' when the ref has no such page.
function committed(repoRoot, ref, rel) {
  const shown = git(repoRoot, ['show', `${ref}:${rel}`]);
  return shown.status === 0 ? shown.stdout : '';
}

const filesOf = (page) => (page.kind === 'map' ? page.files : page.sections.flatMap((s) => s.files));

// Stands in for a description that fails the privacy check.
const WITHHELD = 'description withheld by the privacy check';

// options: { env?, repoName?, call?, head? (a resolveHead answer), fetch? (false: no git fetch) }
// -> { ok, mode, repoName, pages: [paths], changed: [{ path, text }], failed: [{ path, reason }], missing: [...],
//      neutralized: [{ path, categories }] }
async function generateRepoIndex(repoRoot, options = {}) {
  const env = options.env || process.env;
  const mode = state.indexMode(env);
  const repoName = namePart(options.repoName || '') || state.repoNameFor(repoRoot);
  const out = { ok: true, mode, repoName, pages: [], changed: [], failed: [], missing: [], neutralized: [] };
  if (mode === 'off') return out;
  const fail = (page, reason) => { out.ok = false; out.failed.push({ path: page, reason }); return out; };

  // The files and their text come from the remote's base head, never from the working tree (a checkout can lag, be dirty, on an old
  // branch). A repo with no origin is read in place; an origin that cannot be read is named and nothing is built.
  const head = options.head || resolveHead(repoRoot, { fetch: options.fetch });
  if (head.kind === 'unreadable') return fail(null, head.reason);
  const ref = head.kind === 'ref' ? head.ref : null;
  out.head = head.kind === 'ref' ? { kind: 'ref', ref: head.ref, ...(head.stale ? { stale: head.stale } : {}) } : { kind: head.kind };
  const listed = listFiles(repoRoot, ref ? { ref } : {});
  if (!listed.ok) return fail(null, listed.reason);
  const plan = planPages(repoName, listed.files);
  const home = path.join(state.stateDir(env), repoName);
  const linesFile = path.join(home, 'descriptions.json');
  let previous = {};
  try { previous = state.readJson(linesFile, {}); } catch (e) { fail(null, `the stored descriptions cannot be read, so all are written again: ${e.message}`); }
  const bySha = new Map(listed.files.map((f) => [f.path, f.sha]));
  const wanted = plan.pages.flatMap(filesOf).map((file) => ({ path: file, sha: bySha.get(file) }));
  const save = (lines) => state.writeJson(linesFile, lines);
  const described = await describeFiles(wanted, previous, { repoRoot, ref, env, call: options.call, onProgress: save });
  save(described.lines);
  out.missing = described.missing;
  if (!described.ok) out.refused = described.reason;
  const lines = Object.fromEntries(Object.entries(described.lines).filter(([, v]) => v.line).map(([p, v]) => [p, v.line]));
  // Checked as the page will show them. The stored line is kept, so a changed rule applies on the next run.
  const paths = Object.keys(lines);
  const checked = privacyHits(paths.map((p) => oneLine(lines[p])), env);
  if (!checked.ok) return fail(null, checked.reason);
  checked.hits.forEach((hits, i) => {
    if (!hits.length) return;
    lines[paths[i]] = WITHHELD;
    out.neutralized.push({ path: paths[i], categories: [...new Set(hits.map((h) => h.category))] });
  });
  if (out.neutralized.length) console.warn(`wiki-index: ${out.neutralized.length} description(s) withheld by the privacy check`);

  out.plan = plan.pages;
  out.lines = lines;
  const oldRef = ref || baseRef(repoRoot);
  for (const page of plan.pages) {
    out.pages.push(page.path);
    try {
      const old = committed(repoRoot, oldRef, page.path);
      const rendered = renderPage(page, lines, old);
      if (!rendered.ok) { fail(page.path, rendered.reason); continue; }
      state.writeText(path.join(home, 'pages', page.path), rendered.text);
      if (rendered.text !== old) out.changed.push({ path: page.path, text: rendered.text });
    } catch (e) {
      fail(page.path, `the page was not generated: ${e.message}`);
    }
  }
  return out;
}

module.exports = { generateRepoIndex, baseRef, committed, WITHHELD };

if (require.main === module) {
  state.pinArbiter(process.env);
  generateRepoIndex(path.resolve(process.argv[2] || path.join(__dirname, '..', '..'))).then((r) => {
    for (const page of r.changed) process.stdout.write(`${page.path}\n${page.text}\n`);
    const { changed, missing, plan, lines, ...rest } = r;
    process.stdout.write(`${JSON.stringify({ ...rest, changed: changed.map((c) => c.path), missingDescriptions: missing.length })}\n`);
    process.exitCode = r.ok ? 0 : 1;
  }).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
