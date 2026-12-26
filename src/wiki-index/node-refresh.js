'use strict';

// Refreshes one clean repo copy on this node after the primary publishes wiki pages: fast-forward it to the remote's base branch,
// then copy only system-index.md, <dir>/descriptions.json and <dir>/pages into the node's search index. Reached only through refreshRepoCopy.
// Gate: AGENT_MANAGER_WIKI_NODE_REFRESH = off | dry-run | on (default dry-run). Nothing here schedules a run: the caller decides when.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveHead, exportTree } = require('./remote-head.js');
const { stateDir, registeredRepos } = require('./state.js');

function nodeRefreshMode(env = process.env) {
  const mode = String(env.AGENT_MANAGER_WIKI_NODE_REFRESH || '').trim().toLowerCase();
  return mode === 'off' || mode === 'on' ? mode : 'dry-run';
}

const git = (cwd, args) => spawnSync('git', ['-c', 'gc.auto=0', ...args], { cwd, encoding: 'utf8' });

const skipped = (reason) => ({ status: 'skipped', reason });

// Copies only the three parts of an exported tree into dest. -> the relative paths copied, sorted.
function copyThreeParts(tree, dest) {
  const copied = [];
  const put = (rel) => {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.cpSync(path.join(tree, rel), path.join(dest, rel), { recursive: true });
    copied.push(rel);
  };
  if (fs.existsSync(path.join(tree, 'system-index.md'))) put('system-index.md');
  for (const entry of fs.readdirSync(tree, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (fs.existsSync(path.join(tree, entry.name, 'descriptions.json'))) put(path.join(entry.name, 'descriptions.json'));
    if (fs.existsSync(path.join(tree, entry.name, 'pages'))) put(path.join(entry.name, 'pages'));
  }
  return copied.sort();
}

// -> { status: 'off' | 'dry-run' | 'skipped' | 'current' | 'refreshed', reason?, behind?, copied? }. Never throws for a repo problem.
function refreshRepoCopy(repoName, env = process.env, options = {}) {
  const mode = nodeRefreshMode(env);
  if (mode === 'off') return { status: 'off' };
  const dryRun = mode !== 'on';
  let repo;
  try {
    repo = registeredRepos(env).find((r) => r.name === repoName);
  } catch (e) {
    return skipped(`projects list unreadable: ${e.message}`);
  }
  if (!repo) return skipped(`no clean copy registered for ${repoName}`);
  const state = stateDir(env);
  if (fs.existsSync(path.join(state, 'in-use', `${repoName}.lock`))) return skipped('in use: a run holds this copy');
  const repoRoot = repo.repoRoot;
  // A dry run reads only what is already local, so it writes nothing, not even the remote-tracking refs.
  const head = resolveHead(repoRoot, { fetch: dryRun ? false : options.fetch, now: options.now });
  if (head.kind === 'local') return skipped('no origin remote: the local files are the only copy');
  if (head.kind !== 'ref') return skipped(head.reason);
  if (git(repoRoot, ['status', '--porcelain']).stdout.trim()) return skipped('dirty: the working tree has changes');
  const branch = git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  if (branch !== head.base) return skipped(`other branch: checked out ${branch || 'nothing'}, not ${head.base}`);
  const count = (range) => {
    const r = git(repoRoot, ['rev-list', '--count', range]);
    return r.status === 0 ? Number(r.stdout.trim()) : NaN;
  };
  const ahead = count(`${head.ref}..HEAD`);
  const behind = count(`HEAD..${head.ref}`);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return skipped('unreadable: commit counts could not be read');
  if (ahead > 0) return skipped(`ahead: ${ahead} local commit(s) the remote lacks`);
  if (dryRun) return { status: 'dry-run', behind };
  if (behind > 0) {
    const ff = git(repoRoot, ['merge', '--ff-only', head.ref]);
    if (ff.status !== 0) return skipped(`not fast-forwardable: ${String(ff.stderr).trim().slice(0, 200)}`);
  }
  const exported = exportTree(repoRoot, head.ref, path.join(state, 'tmp'));
  if (!exported.ok) return skipped(exported.reason);
  const dest = path.join(state, 'index', repoName);
  let copied;
  try {
    fs.rmSync(dest, { recursive: true, force: true });
    copied = copyThreeParts(exported.dir, dest);
  } finally {
    fs.rmSync(exported.dir, { recursive: true, force: true });
  }
  return { status: behind > 0 ? 'refreshed' : 'current', behind, copied };
}

module.exports = { refreshRepoCopy, nodeRefreshMode };
