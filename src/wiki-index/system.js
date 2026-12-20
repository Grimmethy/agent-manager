'use strict';

// The one system index: the start of the three-step walk. It links each indexed repo's map page [[doc/index/<repo>]].
// It names every registered repo, so it lives in the state folder outside the repos and is never committed.
//
//   node src/wiki-index/system.js     writes it and prints the answer

const fs = require('fs');
const path = require('path');
const state = require('./state.js');
const { pagePath, pageSlug } = require('./plan.js');
const { forkPagePath, forkSlug } = require('./fork-page.js');
const FEATURE_SLUG = 'doc/feature-status';

const systemIndexPath = (env = process.env) => path.join(state.stateDir(env), 'system-index.md');

const plain = (text) => String(text).replace(/[[\]|#\r\n`]/g, ' ').trim();

// repos: [{ name, label?, repoRoot, copy? }] or undefined for the projects list. options: { env?, now? }
// -> { ok, path, indexed: [names], notIndexed: [{ name, since, reason }] } | { ok: false, reason }
function writeSystemIndex(repos, options = {}) {
  const env = options.env || process.env;
  const now = (options.now || (() => new Date().toISOString()))();
  const sinceFile = path.join(state.stateDir(env), 'not-indexed.json');
  try {
    const list = repos || state.registeredRepos(env);
    let since = {};
    try { since = state.readJson(sinceFile, {}); } catch { /* unreadable: the dates start again from now */ }
    const indexed = [];
    const notIndexed = [];
    for (const repo of list) {
      // A fork or copy is indexed by its one page in the state folder; an own repo by the map page it holds.
      const page = repo.copy ? forkPagePath(repo.name, env) : path.join(repo.repoRoot, pagePath(repo.name));
      if (fs.existsSync(page)) indexed.push(repo);
      else notIndexed.push({ name: repo.name, since: since[repo.name] || now, reason: repo.copy ? 'it has no fork page' : 'it has no map page' });
    }
    const lines = ['# System index', ''];
    for (const repo of indexed) lines.push(`- [[${repo.copy ? forkSlug(repo.name) : pageSlug(repo.name)}|${plain(repo.label || repo.name)}]]`);
    // The feature status page (src/wiki-index/feature-status.js), once it exists on this machine.
    if (fs.existsSync(path.join(state.stateDir(env), 'feature-status', 'feature-status.md'))) lines.push(`- [[${FEATURE_SLUG}|Feature status]]`);
    if (notIndexed.length) lines.push('', '## Not indexed', '', ...notIndexed.map((r) => `- ${plain(r.name)} -- not indexed since ${r.since}: ${r.reason}`));
    state.writeText(systemIndexPath(env), `${lines.join('\n')}\n`);
    state.writeJson(sinceFile, Object.fromEntries(notIndexed.map((r) => [r.name, r.since])));
    return { ok: true, path: systemIndexPath(env), indexed: indexed.map((r) => r.name), notIndexed };
  } catch (e) {
    return { ok: false, reason: `the system index was not written: ${e.message}` };
  }
}

module.exports = { writeSystemIndex, systemIndexPath };

if (require.main === module) {
  const out = writeSystemIndex();
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = out.ok ? 0 : 1;
}
