'use strict';

// The feature status page: one row per Feature Forge feature, "N of M items done", counted from the top-level checklist lines of the
// feature's checklist.md, with the repo line of its request page. A rule for every feature, nothing hand-set.
//
// The feature folder is git-ignored and names every feature, so this page is local to the machine: it is written into the state folder
// (never into a repo, never published) and linked from the system index. It is owner-only; members must not be given it.
//
// Reach (src/wiki-index/reach.js): the feature files are untracked, so `git ls-files` never lists them and they cannot be islands.
// A row names the request page as a path in a code span (nothing resolves it); the pages themselves are walked as part of the system index:
// system index -> this page (1 step) -> a section page (2 steps).
//
// Refreshed by the merge event (src/wiki-index/on-merge.js). Merge does not tick checklist lines: Feature Forge ticks them in status.sync when an entry is opened, a board view loads, or the server starts. The post-op runs when an entry is opened or when a sync is posted. No timer.
//
//   node src/wiki-index/feature-status.js     writes the pages and prints the answer

const fs = require('fs');
const path = require('path');
const state = require('./state.js');
const { code, oneLine } = require('./render.js');
const { readPreviousStatus, writePreviousStatus, planTransitions } = require('./feature-status-state.js');
const { emitFeatureCompleted, hasFeatureCompletedListener } = require('../post-op/completion-events.js');

// Completion transitions come from the previous statuses in the state folder (src/wiki-index/feature-status-state.js), not from memory.

const FEATURE_SLUG = 'doc/feature-status';
// Rows on one section page: a longer list is split, so a page stays readable.
const ROWS_PER_PAGE = 50;
const REQUEST_HEAD_BYTES = 8192;

const statusDir = (env = process.env) => path.join(state.stateDir(env), 'feature-status');
const sectionName = (n) => `feature-status-${n}`;

// The feature folder: FEATURE_FORGE_FEATURES_DIR, else the features folder of the registered repo named feature-forge. '' when none.
function featuresDir(env = process.env) {
  if (env.FEATURE_FORGE_FEATURES_DIR) return env.FEATURE_FORGE_FEATURES_DIR;
  try {
    const repo = state.registeredRepos(env).find((r) => r.name === 'feature-forge');
    return repo ? path.join(repo.repoRoot, 'features') : '';
  } catch {
    return '';
  }
}

// -> { done, total } from the top-level `- [ ]` / `- [x]` lines (indented lines are not items), or null when it cannot be read.
function countItems(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let done = 0;
  let total = 0;
  for (const line of text.split('\n')) {
    const m = /^- \[( |x|X)\] /.exec(line);
    if (!m) continue;
    total += 1;
    if (m[1] !== ' ') done += 1;
  }
  return { done, total };
}

// The text after the first `Repo:` line of the request page, or ''.
function repoLine(file) {
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(REQUEST_HEAD_BYTES);
      head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
  const m = /^Repo:[ \t]*(.+)$/m.exec(head);
  return m ? oneLine(m[1]) : '';
}

function rowFor(dir, slug) {
  const request = path.join(dir, slug, 'request.md');
  const counts = countItems(path.join(dir, slug, 'checklist.md'));
  const repo = repoLine(request);
  const status = counts ? `${counts.done} of ${counts.total} items done` : 'status unknown';
  const parts = [status, ...(repo ? [`repo: ${repo}`] : []), ...(fs.existsSync(request) ? [] : ['no request page'])];
  return { slug, counts, text: `- ${code(`features/${slug}/request.md`)} -- ${parts.join('; ')}` };
}

const chunkTitle = (rows) => `${rows[0].slug.slice(0, 24)} to ${rows[rows.length - 1].slug.slice(0, 24)}`;

// options: { env?, repos? } -> { ok, features, pages, unknown, done } | { ok: true, skipped } | { ok: false, reason }
function writeFeatureStatus(options = {}) {
  const env = options.env || process.env;
  const dir = featuresDir(env);
  try {
    if (!dir || !fs.existsSync(dir)) return { ok: true, skipped: 'there is no feature folder on this machine' };
    const slugs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    const rows = slugs.map((s) => rowFor(dir, s));
    const chunks = [];
    for (let i = 0; i < rows.length; i += ROWS_PER_PAGE) chunks.push(rows.slice(i, i + ROWS_PER_PAGE));
    const out = statusDir(env);
    const finished = rows.filter((r) => r.counts && r.counts.total > 0 && r.counts.done === r.counts.total).length;
    const unknown = rows.filter((r) => !r.counts).length;
    const index = ['# Feature status', '',
      'Owner-only: it names every feature. One row per feature; the count is read from the top-level lines of its checklist.', '',
      `${rows.length} features: ${finished} with every item done, ${unknown} with status unknown.`, '', '## Sections', '',
      ...chunks.map((c, i) => `- [[doc/${sectionName(i + 1)}|${chunkTitle(c).replace(/[[\]|#]/g, ' ')}]] -- ${c.length} features`)];
    chunks.forEach((c, i) => state.writeText(path.join(out, `${sectionName(i + 1)}.md`),
      `# Feature status: ${chunkTitle(c)}\n\nBack to the [[${FEATURE_SLUG}|feature status]].\n\n${c.map((r) => r.text).join('\n')}\n`));
    state.writeText(path.join(out, 'feature-status.md'), `${index.join('\n')}\n`);
    // Section pages left over from a longer list.
    for (const f of fs.readdirSync(out)) {
      const n = /^feature-status-(\d+)\.md$/.exec(f);
      if (n && Number(n[1]) > chunks.length) fs.rmSync(path.join(out, f), { force: true });
    }
    // The system index links this page, so it is written again now that the page exists.
    const system = require('./system.js').writeSystemIndex(options.repos, { env });
    if (!system.ok) return { ok: false, reason: system.reason };
    // Completion transitions come from the previous statuses on disk. The whole file is written before anything is announced, so a
    // failed write announces nothing and the next run finds the same transitions again.
    const previous = readPreviousStatus(state.stateDir(env));
    const current = {};
    for (const r of rows) current[r.slug] = r.counts && r.counts.total > 0 && r.counts.done === r.counts.total ? 'complete' : 'open';
    const plan = planTransitions(previous.statuses, current, hasFeatureCompletedListener());
    try {
      writePreviousStatus(state.stateDir(env), plan.stored);
    } catch (e) {
      return { ok: false, reason: `the previous feature statuses were not written: ${e.message}` };
    }
    for (const slug of plan.announce) emitFeatureCompleted(slug);
    return { ok: true, features: rows.length, pages: chunks.length + 1, unknown, done: finished, ...(previous.noPreviousStatus ? { noPreviousStatus: true } : {}) };
  } catch (e) {
    return { ok: false, reason: `the feature status page was not written: ${e.message}` };
  }
}

module.exports = { writeFeatureStatus, countItems, repoLine, statusDir, featuresDir, FEATURE_SLUG, ROWS_PER_PAGE };

if (require.main === module) {
  const out = writeFeatureStatus();
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = out.ok ? 0 : 1;
}
