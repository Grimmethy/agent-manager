#!/usr/bin/env node
'use strict';

// Bridge for python/dashboard/routes/dirty_repo_card.py. Usage: node src/dirty-repo-card.js <list|stash|commit|requeue>
// Actions read one JSON object {repoId} from stdin. The repo is looked up in the server-side list of
// held repos; an id that is not in that list is refused. Prints exactly one JSON object on the last line.

const { getConfig } = require('./config.js');
const actions = require('./dirty-repo-actions.js');

function readStdin() {
  try { return require('fs').readFileSync(0, 'utf8'); } catch { return ''; }
}

function main() {
  const command = process.argv[2];
  const { pipelineDir, repoRoot, applyRepoRoot } = getConfig();
  const repos = actions.listDirtyRepos([repoRoot, applyRepoRoot]);
  if (command === 'list') return { ok: true, repos };
  if (!['stash', 'commit', 'requeue'].includes(command)) return { ok: false, error: `unknown command: ${command}` };
  let body;
  try { body = JSON.parse(readStdin() || '{}'); } catch { return { ok: false, error: 'stdin is not JSON' }; }
  const entry = repos.find((r) => r.repoId === body.repoId);
  if (!entry) return { ok: false, error: 'unknown repo', notFound: true };
  if (command === 'stash') return actions.stashDirtyRepo(entry.repoId);
  if (command === 'commit') return actions.commitDirtyRepo(entry.repoId);
  return actions.requeueBlockedDirtyRepo(entry.repoId, actions.fileQueueDeps(pipelineDir));
}

let result;
try {
  result = main();
} catch (err) {
  result = { ok: false, error: String(err && err.message ? err.message : err).slice(0, 300) };
}
process.stdout.write(`${JSON.stringify(result)}\n`);
