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
const PROCESS_STARTED = Date.now() - process.uptime() * 1000;
const fetchCounts = { fetched: 0, shared: 0 };    // of this process, over all repos

// One fetch per repo for all processes of this machine: the lock and the start time of the last good fetch are one small file in the repo's git folder.
// Whoever gets the lock fetches; the ones that waited read the time and use that fetch when it STARTED after `since` (one that started earlier may have
// read the remote before the push this run is about). A failed fetch leaves the old time, so the next one tries itself. The kernel frees the lock of a process that dies.
// $1 repo, $2 since (ms), $3 seconds to wait for the lock, $4 seconds for the fetch. Exit 97: no file, 98: the wait ended.
const SHARED_FETCH = `
d=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir) || exit 97
f="$d/wiki-index-fetch"
{ exec 9>>"$f"; } 2>/dev/null || exit 97
flock -w "$3" 9 || exit 98
at=$(cat "$f"); now=$(date +%s%3N)
if [[ "$at" =~ ^[0-9]+$ ]] && (( at >= $2 && at <= now )); then echo shared; exit 0; fi
timeout -k 5 "$4" git -c gc.auto=0 -C "$1" fetch -q --no-tags --no-recurse-submodules origin 9>&-
code=$?
[ $code = 124 ] && echo "git fetch took over $4 s" >&2
[ $code = 0 ] && echo "$now" > "$f"
exit $code`;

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
  const since = Math.floor(Math.max(PROCESS_STARTED, Date.now() - FETCH_TTL_MS));
  const seconds = FETCH_TIMEOUT_MS / 1000;
  let done = spawnSync('bash', ['-c', SHARED_FETCH, 'fetch', repoRoot, String(since), String(seconds + 10), String(seconds)], { encoding: 'utf8' });
  // No lock to be had (a read-only git folder, no flock, a holder that hangs): fetch alone, as before.
  if (done.status === null || [97, 98, 127].includes(done.status)) done = git(repoRoot, ['fetch', '-q', '--no-tags', '--no-recurse-submodules', 'origin'], { timeout: FETCH_TIMEOUT_MS });
  if (done.status === 0) fetchCounts[String(done.stdout).trim() === 'shared' ? 'shared' : 'fetched'] += 1;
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

module.exports = { resolveHead, fetchCounts, baseRefOf, hasFile, showFile, exportTree, tempIndexDir };
