'use strict';

// Dirty-repo card logic: list repos that carry a repo-level apply hold and act on one of them.
// Actions: stash (labelled), commit (labelled), requeue blocked (dirty-clone records only).
// There is deliberately no discard. Every action is triggered by a person; no timers, no polling.
// git runs through execFileSync with an argument array (no shell). `git` and the queue deps can be injected.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { getRepoApplyHold, clearRepoApplyHold } = require('./lib/repo-apply-hold.js');
const { releaseDirtyCloneBlocks } = require('./dirty-clone-release.js');

function defaultGit(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function errText(err) {
  const stderr = err && err.stderr ? String(err.stderr).trim() : '';
  return (stderr || (err && err.message) || String(err)).slice(0, 300);
}

function writerText(lastWriter) {
  if (!lastWriter) return null;
  if (typeof lastWriter === 'string') return lastWriter;
  if (typeof lastWriter === 'object') {
    const names = [...new Set(Object.values(lastWriter).filter((v) => typeof v === 'string' && v))];
    return names.length ? names.join(', ') : null;
  }
  return null;
}

// repos: array of repo roots. Returns one entry per repo that has a hold. A corrupt record becomes an
// entry with an `error` field and does not abort the list.
function listDirtyRepos(repos) {
  const out = [];
  for (const repo of [...new Set(repos.filter(Boolean))]) {
    const name = path.basename(repo);
    let hold;
    try {
      hold = getRepoApplyHold(repo);
    } catch (err) {
      out.push({ repoId: repo, name, files: [], lastWriter: null, at: null, reason: null, error: errText(err) });
      continue;
    }
    if (!hold) continue;
    out.push({
      repoId: repo,
      name,
      files: Array.isArray(hold.files) ? hold.files.map(String) : [],
      lastWriter: writerText(hold.lastWriter),
      at: hold.at || null,
      reason: hold.reason || null,
    });
  }
  return out;
}

function stamp(now) {
  return (now || new Date()).toISOString();
}

// git stash push -m <label> (the plumbing form takes no label). The hold is cleared only after the
// labelled entry is confirmed in `git stash list`.
function stashDirtyRepo(repo, deps = {}) {
  const git = deps.git || defaultGit;
  const label = `agent-manager-dirty-${path.basename(repo)}-${stamp(deps.now)}`;
  try {
    git(repo, ['stash', 'push', '--include-untracked', '-m', label]);
    const list = git(repo, ['stash', 'list']);
    if (!String(list).includes(label)) return { ok: false, error: 'nothing was stashed (no local changes)' };
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
  clearRepoApplyHold(repo);
  return { ok: true, label, message: `stashed as "${label}"` };
}

function commitDirtyRepo(repo, deps = {}) {
  const git = deps.git || defaultGit;
  const label = `agent-manager-dirty-commit-${path.basename(repo)}-${stamp(deps.now)}`;
  try {
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', label]);
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
  clearRepoApplyHold(repo);
  return { ok: true, label, message: `committed as "${label}"` };
}

// Queue deps over <pipelineDir>/queue, same shape scripts/sweep-dirty-clone-blocks.js uses.
function fileQueueDeps(pipelineDir) {
  const blockedDir = path.join(pipelineDir, 'queue', 'blocked');
  const approvedDir = path.join(pipelineDir, 'queue', 'approved');
  return {
    listBlocked() {
      if (!fs.existsSync(blockedDir)) return [];
      return fs.readdirSync(blockedDir)
        .filter((n) => n.endsWith('.json'))
        .flatMap((n) => {
          try { return [JSON.parse(fs.readFileSync(path.join(blockedDir, n), 'utf8'))]; } catch { return []; }
        });
    },
    saveRecord(rec) {
      fs.mkdirSync(approvedDir, { recursive: true });
      fs.writeFileSync(path.join(approvedDir, `${rec.id}.json`), JSON.stringify(rec, null, 2));
      fs.unlinkSync(path.join(blockedDir, `${rec.id}.json`));
    },
  };
}

// Moves only records blocked with the dirty-clone prefix for this repo; everything else is left alone.
function requeueBlockedDirtyRepo(repo, queueDeps) {
  try {
    const { released } = releaseDirtyCloneBlocks(repo, queueDeps);
    return { ok: true, moved: released.length, ids: released, message: `requeued ${released.length} blocked record(s)` };
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
}

module.exports = { listDirtyRepos, stashDirtyRepo, commitDirtyRepo, requeueBlockedDirtyRepo, fileQueueDeps };
