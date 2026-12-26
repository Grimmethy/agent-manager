'use strict';

// Run by hand once: index the repos already registered. An own repo gets its pages, a codebase map when it has none, and its
// counts (the merge handler's run); a fork or copy gets its one page; then the system index and the map status are written.
// There is no count limit, and a second run changes nothing that did not change. One repo failing never stops the others.
// It publishes only when the roll-out switch is on (src/wiki-index/state.js rolloutMode), else it builds in the state folder.
//
//   node src/wiki-index/rollout.js [repo folder ...]     no folder = every registered repo; exit 1 when a repo failed

const path = require('path');
const { onBranchMerged } = require('./on-merge.js');
const { forkPage } = require('./fork-page.js');
const { writeSystemIndex } = require('./system.js');
const { mapStatus } = require('./map-status.js');
const state = require('./state.js');

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

// The files of one repo whose model call failed (src/wiki-index/on-merge.js row.failedFiles); 0 when the run described no file.
const failedFilesOf = (row) => (row && Number.isInteger(row.failedFiles) && row.failedFiles > 0 ? row.failedFiles : 0);

async function indexRepo(repo, env, options) {
  if (repo.copy) {
    const page = forkPage(repo.repoRoot, { env });
    return page.ok ? { kind: 'copy', ok: true, failedFiles: 0 } : { kind: 'copy', ok: false, failedFiles: 0, reason: page.reason };
  }
  const run = await onBranchMerged(repo.repoRoot, { env, call: options.call, repos: options.all, pipelineDir: repo.pipelineDir, force: true });
  if (run.action !== 'ran') return { kind: 'own', ok: true, failedFiles: 0, note: run.action };
  const last = run.rows[run.rows.length - 1];
  const out = { kind: 'own', ok: last.clean, failedFiles: failedFilesOf(last), pages: last.changed, mapWritten: last.mapWritten, published: last.published && last.published.action, reach: last.reach };
  return last.clean ? out : { ...out, reason: last.problems.join('; ') };
}

// options: { env?, repos? (else the projects list), only? [folders], call?, onRow?(row) }
// -> { ok, mode, rows: [{ name, kind, ok, failedFiles, reason? }], reason? }  failedFiles: the repo's files whose model call failed
async function rollout(options = {}) {
  const base = options.env || process.env;
  const mode = state.rolloutMode(base);
  const out = { ok: true, mode, rows: [] };
  if (mode === 'off') return out;
  const env = state.pinArbiter({ ...base, WIKI_INDEX: mode, AGENT_MANAGER_PIPELINE_DIR: base.AGENT_MANAGER_PIPELINE_DIR || PACKAGE_ROOT });
  let all;
  try {
    all = options.repos || state.registeredRepos(env);
  } catch (e) {
    return { ...out, ok: false, reason: `the projects list cannot be read: ${e.message}` };
  }
  const only = options.only && options.only.length ? new Set(options.only.map(state.realOf)) : null;
  const names = new Map();
  for (const repo of all) {
    const name = state.repoNameFor(repo.repoRoot);
    const taken = names.get(name);
    if (!taken) names.set(name, repo.repoRoot);
    if (only && !only.has(state.realOf(repo.repoRoot))) continue;
    let row;
    // Pages and counts are kept by folder name, so a second folder of the same name would write over the first.
    if (taken && state.realOf(taken) !== state.realOf(repo.repoRoot)) row = { kind: 'own', ok: false, failedFiles: 0, reason: 'its folder name is used by another registered repo' };
    else {
      try {
        row = await indexRepo(repo, env, { call: options.call, all });
      } catch (e) {
        row = { kind: repo.copy ? 'copy' : 'own', ok: false, failedFiles: 0, reason: String((e && e.message) || e).slice(0, 300) };
      }
    }
    row = { name, ...row };
    out.rows.push(row);
    if (!row.ok) out.ok = false;
    if (options.onRow) options.onRow(row);
  }
  const system = writeSystemIndex(all, { env });
  const status = mapStatus({ env, repos: all });
  const failed = [system, status].find((r) => !r.ok);
  if (failed) return { ...out, ok: false, reason: failed.reason };
  return out;
}

module.exports = { rollout };

if (require.main === module) {
  rollout({ only: process.argv.slice(2).map((p) => path.resolve(p)), onRow: (row) => process.stdout.write(`${JSON.stringify(row)}\n`) })
    .then((r) => {
      process.stdout.write(`${JSON.stringify({ ok: r.ok, mode: r.mode, repos: r.rows.length, failed: r.rows.filter((x) => !x.ok).map((x) => x.name), failedFiles: r.rows.reduce((n, x) => n + failedFilesOf(x), 0), reason: r.reason })}\n`);
      process.exitCode = r.ok ? 0 : 1;
    })
    .catch((e) => { console.error(e.message); process.exitCode = 1; });
}
