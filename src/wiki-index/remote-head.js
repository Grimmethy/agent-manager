'use strict';

// Where the wiki index reads a repo from: the remote's merged head of its base branch, never the repo's local checkout.
// A local checkout can sit on an old branch, behind origin, dirty, and unable to fast-forward, so reading it says "no map page"
// for pages that are on the remote. Only `git fetch` (object store and remote-tracking refs, no working-tree change), `git show`,
// `git cat-file`, `git ls-files` on a throwaway index and `git archive` are used: the checkout is never written.
//
//   resolveHead(repoRoot, { fetch?, now? }) -> { kind: 'ref', ref, base, stale? } | { kind: 'local' } | { kind: 'unreadable', reason }
//     kind 'local': the repo has no `origin` at all (a local-only repo), so its own files are the only copy.
//     kind 'unreadable': it has an origin but no base-branch ref could be read; the reason starts "remote unreadable".

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const FETCH_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 120 * 1000;
const fetched = new Map();

const git = (repoRoot, args, options = {}) => spawnSync('git', ['-c', 'gc.auto=0', '-C', repoRoot, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });

// The remote default branch when git knows it, else origin/main, else origin/master.
function baseRefOf(repoRoot) {
  const head = git(repoRoot, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  const candidates = [head.status === 0 ? head.stdout.trim() : '', 'refs/remotes/origin/main', 'refs/remotes/origin/master'];
  return candidates.find((ref) => ref && git(repoRoot, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).status === 0) || '';
}

function fetchOrigin(repoRoot, now) {
  const key = (() => { try { return fs.realpathSync(repoRoot); } catch { return repoRoot; } })();
  const before = fetched.get(key);
  if (before && now - before.at < FETCH_TTL_MS) return before.error;
  const done = git(repoRoot, ['fetch', '-q', '--no-tags', '--no-recurse-submodules', 'origin'], { timeout: FETCH_TIMEOUT_MS });
  const error = done.status === 0 ? '' : String((done.error && done.error.message) || done.stderr || 'git fetch failed').trim().slice(0, 200);
  fetched.set(key, { at: now, error });
  return error;
}

function resolveHead(repoRoot, options = {}) {
  const now = options.now ? options.now() : Date.now();
  if (git(repoRoot, ['remote', 'get-url', 'origin']).status !== 0) return { kind: 'local' };
  const problem = options.fetch === false ? '' : fetchOrigin(repoRoot, now);
  const ref = baseRefOf(repoRoot);
  if (!ref) return { kind: 'unreadable', reason: `remote unreadable: no base branch of origin can be read${problem ? ` (fetch: ${problem})` : ''}` };
  return { kind: 'ref', ref, base: ref.replace(/^refs\/remotes\/origin\//, ''), ...(problem ? { stale: problem } : {}) };
}

const hasFile = (repoRoot, ref, rel) => git(repoRoot, ['cat-file', '-e', `${ref}:${rel}`]).status === 0;

// -> the file's text on the ref, or null when it is not there.
function showFile(repoRoot, ref, rel) {
  const shown = git(repoRoot, ['show', `${ref}:${rel}`]);
  return shown.status === 0 ? shown.stdout : null;
}

// A clean copy of the ref's tree in a new folder under `parent`, for the checks that read plain files. -> { ok, dir } | { ok: false, reason }.
function exportTree(repoRoot, ref, parent) {
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, 'export-'));
  const done = spawnSync('bash', ['-o', 'pipefail', '-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'export', repoRoot, ref, dir], { encoding: 'utf8' });
  if (done.status === 0) return { ok: true, dir };
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: false, reason: `remote unreadable: the tree of ${ref} could not be exported: ${String(done.stderr).trim().slice(0, 200)}` };
}

const tempIndexDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-index-'));

module.exports = { resolveHead, baseRefOf, hasFile, showFile, exportTree, tempIndexDir };
