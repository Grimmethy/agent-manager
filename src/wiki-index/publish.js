'use strict';

// Sends generated index pages to main through the normal merge path.
//
// The pages are committed in a scratch worktree on an agent/ branch of the repo, pushed to its existing remote `origin`, and given a
// finished task record, so the existing branch checks and the merger land them. A live checkout is never written. Pages equal to
// main make no branch, so merging an index branch starts nothing new. An earlier index branch still waiting does not hold a new one back; only a rejected one does.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { detectDefaultBranch } = require('../git-runner.js');
const { baseRefOf } = require('./remote-head.js');
const { INDEX_DIR, namePart } = require('./plan.js');
const { privacyHits } = require('./privacy.js');
const state = require('./state.js');

const REJECTED = ['needs-work', 'discard'];
const PAGE_PATH = new RegExp(`^${INDEX_DIR}/[a-z0-9-]+\\.md$`);
// The one other file published: a codebase map written for a repo that had none. It is left out when main already has one.
const MAP_REL = 'docs/agents/codebase-map.md';
const commitMessage = (repoName) => `Wiki index pages of ${repoName}`;
const branchPrefix = (repoName) => `agent/adhoc-wiki-index-pages-of-${repoName}-`;

function git(cwd, args) {
  const done = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (done.error || done.status !== 0) throw new Error(`git ${args[0]} failed: ${String((done.error && done.error.message) || done.stderr).trim().slice(0, 300)}`);
  return done.stdout.trim();
}

// Like git, but keeps stdout exactly as git wrote it (no trim), so a stored diff equals `git diff` byte for byte.
function gitRaw(cwd, args) {
  const done = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (done.error || done.status !== 0) throw new Error(`git ${args[0]} failed: ${String((done.error && done.error.message) || done.stderr).trim().slice(0, 300)}`);
  return done.stdout;
}

const merged = (repoRoot, sha, ref) => spawnSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', sha, ref]).status === 0;

// Stores rawDiff (base...sha, untrimmed) on the waiting branch's task record. A record that already has rawDiff is left alone;
// a missing record is written the way publish writes one. Git failure throws, so the caller answers with its failure reason.
function backfillDiff(repoRoot, base, waiting, repoName, pipelineDir, at) {
  const id = waiting.branch.slice('agent/'.length);
  const file = path.join(pipelineDir, 'queue', 'done', `${id}.json`);
  const record = fs.existsSync(file) ? state.readJson(file, null) : null;
  if (record && typeof record.rawDiff === 'string') return;
  git(repoRoot, ['fetch', '-q', 'origin', waiting.branch]);
  const range = `refs/remotes/origin/${base}...${waiting.sha}`;
  const rawDiff = gitRaw(repoRoot, ['diff', range]);
  if (!record) {
    const pages = git(repoRoot, ['diff', '--name-only', range]).split('\n').filter(Boolean);
    writeRecord(pipelineDir, repoRoot, id, repoName, pages, at, rawDiff);
    return;
  }
  record.rawDiff = rawDiff;
  record.history = [...(record.history || []), { stage: 'diff-recorded', at, detail: `rawDiff set from agent/${id} (backfill)` }];
  state.writeJson(file, record);
}

// Whether the branch conflicts with main as it is now. Exit 1 of merge-tree is a conflict; any other failure is not taken for one.
function conflicts(repoRoot, branch, sha, ref) {
  git(repoRoot, ['fetch', '-q', 'origin', branch]);
  return spawnSync('git', ['-C', repoRoot, 'merge-tree', '--write-tree', ref, sha], { stdio: 'ignore' }).status === 1;
}

// Needs-work, or discarded only because newer index branches replaced it (the Needs-Work worker's words, agent-manager-pipeline-ops src/nw-judge.js).
// A discard for any other reason judged the pages themselves and keeps holding.
const replaceable = (found) => !!found && (found.verdict === 'needs-work'
  || (found.verdict === 'discard' && [].concat(found.reasons || []).some((r) => /\bsupersede\(s\) this branch\b/.test(String(r)))));

// A branch like that which conflicts with main is passed over: it can never land as it is, and the pages are generated again from main, so the new branch replaces it.
// An earlier index branch that is still not on main, with the verdict recorded for it: { branch, sha, verdict } or null.
function waitingBranch(repoRoot, repoName, base, pipelineDir) {
  const own = new RegExp(`^${branchPrefix(repoName)}\\d+$`);
  for (const line of git(repoRoot, ['ls-remote', '--heads', 'origin', `refs/heads/${branchPrefix(repoName)}*`]).split('\n')) {
    const [sha, ref] = line.split('\t');
    const branch = String(ref || '').replace('refs/heads/', '');
    if (!own.test(branch) || merged(repoRoot, sha, `refs/remotes/origin/${base}`)) continue;
    const store = state.readJson(path.join(pipelineDir, 'queue', 'branch-verdicts.json'), {});
    const found = store[branch] && store[branch][sha];
    if (replaceable(found) && conflicts(repoRoot, branch, sha, `refs/remotes/origin/${base}`)) continue;
    return { branch, sha, verdict: found ? found.verdict : null };
  }
  return null;
}

// The base the index branch is made from and the check reads: the remote's own default (origin/HEAD), main then master only when origin/HEAD is absent.
// detectDefaultBranch tries main first, which picked a stray main over a real master. The base is fetched from origin.
function baseBranch(repoRoot) {
  const baseRef = baseRefOf(repoRoot);
  const base = baseRef ? baseRef.replace(/^refs\/remotes\/origin\//, '') : detectDefaultBranch(repoRoot);
  git(repoRoot, ['fetch', '-q', 'origin', base]);
  return base;
}

// The one rule for an earlier index branch of this repo that was rejected. -> { base, waiting, reason }; reason is the text to refuse with, or null. Git failure throws.
function earlierBranch(repoRoot, pipelineDir) {
  const base = baseBranch(repoRoot);
  const waiting = waitingBranch(repoRoot, namePart(state.repoNameFor(repoRoot)), base, pipelineDir);
  const rejected = waiting && REJECTED.includes(waiting.verdict);
  return { base, waiting, reason: rejected ? `the earlier index branch ${waiting.branch} was rejected (${waiting.verdict})` : null };
}

// -> the reason text when an earlier index branch of this repo was rejected, else null. Throws when git cannot say (no origin, offline).
function rejectedIndexBranch(repoRoot, { pipelineDir } = {}) {
  return earlierBranch(repoRoot, pipelineDir).reason;
}

function writeRecord(pipelineDir, repoRoot, id, repoName, pages, at, rawDiff) {
  const record = {
    id,
    domain: 'adhoc',
    source: 'wiki-index',
    title: `Wiki index pages of ${repoName}`,
    promptContext: { rawText: `Generated index pages (src/wiki-index), ${pages.length} file(s) under ${INDEX_DIR}/:\n${pages.join('\n')}` },
    generatedForRepoRoot: repoRoot,
    status: 'done',
    terminalDisposition: 'pending-merge',
    createdAt: at,
    history: [{ stage: 'published', at, detail: `pushed branch agent/${id}` }],
    rawDiff,
  };
  state.writeJson(path.join(pipelineDir, 'queue', 'done', `${id}.json`), record);
}

// -> null when every page passes the privacy check, else the reason. The reason names places and categories, never the matched words.
function refusedByPrivacy(repoName, pages, env) {
  // The path is checked as the first line of each page; the commit message carries the repo name.
  const checked = privacyHits([...pages.map((p) => `${p.path}\n${p.text}`), commitMessage(repoName)], env);
  if (!checked.ok) return `nothing is published: ${checked.reason}`;
  const where = checked.hits.flatMap((hits, i) => hits.map((h) => (i < pages.length ? `${pages[i].path} line ${h.line - 1} [${h.category}]` : `the commit message [${h.category}]`)));
  return where.length ? `nothing is published: the privacy check has ${where.length} hit(s): ${where.slice(0, 5).join(', ')}` : null;
}

// pages: [{ path, text }]. options: { env?, pipelineDir, now?() in milliseconds }
// -> { ok: true, action: 'none' | 'waiting' | 'published', branch? } | { ok: false, reason }
function publishPages(repoRoot, pages, options = {}) {
  const env = options.env || process.env;
  const stamp = (options.now || Date.now)();
  if (!pages.length) return { ok: true, action: 'none' };
  const stray = pages.find((p) => p.path !== MAP_REL && !PAGE_PATH.test(p.path));
  if (stray) return { ok: false, reason: `only pages under ${INDEX_DIR}/ are published, not ${stray.path}` };
  if (!options.pipelineDir) return { ok: false, reason: 'no pipeline folder for the task record' };
  const repoName = state.repoNameFor(repoRoot);
  const refused = refusedByPrivacy(repoName, pages, env);
  if (refused) return { ok: false, reason: refused };
  let worktree = null;
  try {
    git(repoRoot, ['remote', 'get-url', 'origin']);
    const { base, waiting, reason } = earlierBranch(repoRoot, options.pipelineDir);
    if (reason) return { ok: false, reason };
    // An earlier unmerged index branch without a rejection no longer holds publishing: its record is backfilled and this call makes its own branch.
    if (waiting) backfillDiff(repoRoot, base, waiting, repoName, options.pipelineDir, new Date(stamp).toISOString());

    const id = `${branchPrefix(namePart(repoName)).slice('agent/'.length)}${stamp}`;
    const work = path.join(state.stateDir(env), 'worktrees');
    fs.mkdirSync(work, { recursive: true });
    worktree = path.join(work, id);
    // No checkout: only the pages are written there, so no other file of the repo is copied.
    git(repoRoot, ['worktree', 'add', '-q', '--detach', '--no-checkout', worktree, `refs/remotes/origin/${base}`]);
    git(worktree, ['reset', '-q']);
    const hasMap = spawnSync('git', ['-C', repoRoot, 'cat-file', '-e', `refs/remotes/origin/${base}:${MAP_REL}`]).status === 0;
    const writing = hasMap ? pages.filter((p) => p.path !== MAP_REL) : pages;
    if (!writing.length) return { ok: true, action: 'none' };
    for (const page of writing) {
      const to = path.join(worktree, page.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, page.text);
    }
    git(worktree, ['add', '--', ...writing.map((p) => p.path)]);
    const changed = git(worktree, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
    if (!changed.length) return { ok: true, action: 'none' };
    git(worktree, ['commit', '-q', '-m', commitMessage(repoName)]);
    // The diff of the commit about to be pushed; if git cannot give it, nothing is pushed.
    const rawDiff = gitRaw(repoRoot, ['diff', `refs/remotes/origin/${base}...${git(worktree, ['rev-parse', 'HEAD'])}`]);
    git(worktree, ['push', '-q', 'origin', `HEAD:refs/heads/agent/${id}`]);
    writeRecord(options.pipelineDir, repoRoot, id, repoName, changed, new Date(stamp).toISOString(), rawDiff);
    return { ok: true, action: 'published', branch: `agent/${id}` };
  } catch (e) {
    return { ok: false, reason: `the index branch was not made: ${e.message}` };
  } finally {
    // The scratch worktree this call made, nothing else.
    if (worktree && fs.existsSync(worktree)) spawnSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktree]);
  }
}

module.exports = { publishPages, rejectedIndexBranch, branchPrefix };
