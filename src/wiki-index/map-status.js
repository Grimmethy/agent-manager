'use strict';

// Which registered repos have no codebase map, since when, and what is wrong in the maps that exist (src/codebase-map-check.js).
// Stored in the state folder, outside every repo: it names other repos. A fork or copy needs no map (it has one page).
//
//   node src/wiki-index/map-status.js     records it and prints the answer

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const state = require('./state.js');
const { checkCodebaseMap, MAP_REL } = require('../codebase-map-check.js');
const { resolveHead, hasFile, exportTree } = require('./remote-head.js');

const mapStatusFile = (env = process.env) => path.join(state.stateDir(env), 'map-status.json');

// The commit a ref points at, or null. A row records it, so a later record can tell that the repo's head did not move.
function commitOf(repoRoot, ref) {
  const r = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '-q', `${ref}^{commit}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

// True only for a previous row that was clean (a read with no failures, every link checked and no reason) and was read from this same commit.
function keepsRow(previous, commit) {
  if (!previous || !previous.commit || previous.commit !== commit) return false;
  if (previous.state !== 'read' || previous.linksUnchecked || previous.reason) return false;
  const f = previous.failures;
  return !f || [f.files, f.ranges, f.links].every((list) => list.length === 0);
}

// One row. previous is the repo's row of the last record, so "missing since" keeps the first time it was seen.
function rowFor(repo, previous, env, now, check, fetchOrigin) {
  const base = { name: repo.name, repoRoot: repo.repoRoot, ...(repo.copy ? { copy: true } : {}) };
  try {
    fs.readdirSync(repo.repoRoot);
  } catch (e) {
    return { ...base, state: 'unreadable', reason: `the repo folder cannot be read: ${e.code || e.message}` };
  }
  if (repo.copy) return { ...base, state: 'copy' };
  try {
    // The map is read from the remote's merged head of the base branch, in a clean export; only a repo with no origin is read in place.
    const head = resolveHead(repo.repoRoot, { fetch: fetchOrigin });
    if (head.kind === 'unreadable') return { ...base, state: 'unreadable', reason: head.reason };
    // A head that did not move (same commit, not stale) keeps its clean row from the last record: no export, no check.
    const commit = head.kind === 'ref' ? commitOf(repo.repoRoot, head.ref) : null;
    if (commit && !head.stale && keepsRow(previous, commit)) return { ...previous, ...base, commit };
    const stamp = (row) => (commit ? { ...row, commit } : row);
    let root = repo.repoRoot;
    let exported = null;
    if (head.kind === 'ref') {
      if (!hasFile(repo.repoRoot, head.ref, MAP_REL)) return stamp({ ...base, state: 'read', hasMap: false, missingSince: (previous && previous.missingSince) || now });
      const made = exportTree(repo.repoRoot, head.ref, path.join(state.stateDir(env), 'exports'));
      if (!made.ok) return stamp({ ...base, state: 'unreadable', reason: made.reason });
      exported = made.dir;
      root = exported;
    }
    let answer;
    try { answer = check(root, { env, ignoreRoot: repo.repoRoot }); } finally { if (exported) fs.rmSync(exported, { recursive: true, force: true }); }
    if (answer.map === 'missing') return stamp({ ...base, state: 'read', hasMap: false, missingSince: (previous && previous.missingSince) || now });
    if (answer.map === 'unreadable') return stamp({ ...base, state: 'unreadable', reason: answer.reason });
    const failures = { files: [...answer.missing, ...answer.drifted], ranges: answer.overruns, links: [...answer.links.unresolved, ...answer.links.malformed] };
    return stamp({ ...base, state: 'read', hasMap: true, failures, ...(answer.links.checked ? {} : { linksUnchecked: answer.links.reason }),
      ...(answer.reason ? { reason: answer.reason } : {}) });
  } catch (e) {
    return { ...base, state: 'unreadable', reason: `the map check failed: ${String(e.message).slice(0, 200)}` };
  }
}

// options: { env?, repos? (else the projects list), now?, check? } -> { ok: true, at, repos: [rows] } | { ok: false, reason }
function mapStatus(options = {}) {
  const env = options.env || process.env;
  const now = (options.now || (() => new Date().toISOString()))();
  try {
    const seen = new Map();
    for (const repo of options.repos || state.registeredRepos(env)) {
      const real = state.realOf(repo.repoRoot);
      if (!seen.has(real)) seen.set(real, { ...repo, repoRoot: real });
    }
    let previous = [];
    try { previous = state.readJson(mapStatusFile(env), { repos: [] }).repos; } catch { /* unreadable: the dates start again from now */ }
    const before = new Map(previous.map((r) => [r.repoRoot, r]));
    const repos = [...seen.values()].map((repo) => rowFor(repo, before.get(repo.repoRoot), env, now, options.check || checkCodebaseMap, options.fetch));
    const record = { at: now, repos };
    state.writeJson(mapStatusFile(env), record);
    return { ok: true, ...record };
  } catch (e) {
    return { ok: false, reason: `the map status was not recorded: ${e.message}` };
  }
}

module.exports = { mapStatus, mapStatusFile };

if (require.main === module) {
  const out = mapStatus();
  process.stdout.write(`${JSON.stringify(out, null, 1)}\n`);
  process.exitCode = out.ok ? 0 : 1;
}
