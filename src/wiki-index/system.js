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
const { machineRows, readLastPages, writeLastPages } = require('./machine-rows.js');
const { resolveHead, hasFile } = require('./remote-head.js');
const FEATURE_SLUG = 'doc/feature-status';

const systemIndexPath = (env = process.env) => path.join(state.stateDir(env), 'system-index.md');

const plain = (text) => String(text).replace(/[[\]|#\r\n`]/g, ' ').trim();

// repos: [{ name, label?, repoRoot, copy? }] or undefined for the projects list. options: { env?, now?, fetch? (false: no git fetch), machines? ({ names, pagesByMachine? }: one row per machine) }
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
      // An own repo is read from the remote's merged head of its base branch (a local checkout may lag it); only a repo with no
      // origin at all is read from its own files. A remote that cannot be read is said so, never "no map page".
      const head = repo.copy ? { kind: 'local' } : resolveHead(repo.repoRoot, { fetch: options.fetch });
      const rel = pagePath(repo.name);
      const found = repo.copy ? fs.existsSync(forkPagePath(repo.name, env))
        : head.kind === 'ref' ? hasFile(repo.repoRoot, head.ref, rel) : head.kind === 'local' && fs.existsSync(path.join(repo.repoRoot, rel));
      if (found) indexed.push(repo);
      else notIndexed.push({ name: repo.name, since: since[repo.name] || now, reason: repo.copy ? 'it has no fork page' : head.kind === 'unreadable' ? head.reason : 'it has no map page' });
    }
    const lines = ['# System index', ''];
    for (const repo of indexed) lines.push(`- [[${repo.copy ? forkSlug(repo.name) : pageSlug(repo.name)}|${plain(repo.label || repo.name)}]]`);
    // The feature status page (src/wiki-index/feature-status.js), once it exists on this machine.
    if (fs.existsSync(path.join(state.stateDir(env), 'feature-status', 'feature-status.md'))) lines.push(`- [[${FEATURE_SLUG}|Feature status]]`);
    // The machine rows: a machine with pages links its machine page and is dated now; a machine without pages (off, or never indexed) keeps its stored last-pages date.
    let machineMap = null;
    // A caller that names no machines still keeps the section once the machine index is switched on (machine-start.js).
    const machines = options.machines || require('./machine-start.js').indexMachines(env);
    if (machines) {
      const names = machines.names || [];
      const pagesByMachine = machines.pagesByMachine || {};
      const lastPages = readLastPages(state.stateDir(env));
      const rows = machineRows({ machines: names, pagesByMachine, lastPagesByMachine: lastPages, now });
      machineMap = { ...lastPages };
      lines.push('', '## Machines', '');
      for (const row of rows) {
        if (row.kind === 'linked') {
          machineMap[row.machine] = now;
          lines.push(`- [[${row.href.replace(/\.md$/, '')}|${plain(row.text)}]]`);
        } else {
          if (machineMap[row.machine] === undefined) machineMap[row.machine] = row.since;
          lines.push(`- ${plain(row.machine)} -- ${row.text} since ${plain(row.since)}`);
        }
      }
    }
    if (notIndexed.length) lines.push('', '## Not indexed', '', ...notIndexed.map((r) => `- ${plain(r.name)} -- not indexed since ${r.since}: ${r.reason}`));
    state.writeText(systemIndexPath(env), `${lines.join('\n')}\n`);
    state.writeJson(sinceFile, Object.fromEntries(notIndexed.map((r) => [r.name, r.since])));
    if (machineMap) writeLastPages(state.stateDir(env), machineMap);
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
