'use strict';

// Sweep planner and remover for the top-level entries of a scratch folder (/dev/shm, /tmp, the test temp folder).
//
// shmSweep() lists the entries of `root` that may be removed; it deletes nothing and has no timer: the caller decides when to run it.
// removeEntry() removes one of them. The age, name and keep rules are in scratch-rules.js, the "leave it alone" reads in scratch-guards.js.

const fs = require('fs');
const path = require('path');
const { DAY_MS, KEEP_LIST, isProtectedName } = require('./scratch-rules');
const { topNames, isLiveWorktree } = require('./scratch-guards');

// root: directory to scan. now: ms timestamp. uid: owner to match. keepList: names to skip (replaces the built-in keep and never rules when
// given). match: which names may go in this root. inUse, worktrees, mounts: sets of absolute paths that protect the entry holding them.
// kept says why old entries of this user were left.
function shmSweep({ root, now = Date.now(), uid = process.getuid(), keepList, match = () => true, inUse = new Set(), worktrees = new Set(), mounts = new Set() } = {}) {
  const entries = [];
  const kept = { unknown: 0, inUse: 0, worktree: 0, mount: 0, protected: 0 };
  const isKept = keepList ? (name) => keepList.includes(name) : isProtectedName;
  const names = fs.readdirSync(root).sort();
  const [busy, trees, mounted] = [inUse, worktrees, mounts].map((paths) => topNames(root, paths));
  for (const name of names) {
    const p = path.join(root, name);
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (e) {
      if (e && e.code === 'ENOENT') continue; // vanished between readdir and lstat
      throw e;
    }
    if (st.isSymbolicLink()) continue;
    if (st.uid !== uid) continue;
    if (st.mtimeMs >= now - DAY_MS) continue;
    let why = null;
    if (isKept(name)) why = 'protected';
    else if (!match(name)) why = 'unknown';
    else if (busy.has(name)) why = 'inUse';
    else if (trees.has(name) || (st.isDirectory() && isLiveWorktree(p))) why = 'worktree';
    else if (mounted.has(name)) why = 'mount';
    if (why) kept[why] += 1;
    else entries.push({ path: p, mtime: st.mtimeMs, size: st.size });
  }
  return { entries, removed: [], kept };
}

// Gives the owner read, write and search back on every folder inside (never through a symlink), so that a tree with closed folders can go.
function openFolders(p) {
  const st = fs.lstatSync(p);
  if (!st.isDirectory()) return;
  fs.chmodSync(p, st.mode | 0o700);
  for (const name of fs.readdirSync(p)) openFolders(path.join(p, name));
}

// Removes one top-level entry of `root`. A path that is not directly inside the root is refused. Symlinks are removed as links.
function removeEntry(root, p) {
  if (path.dirname(path.resolve(p)) !== path.resolve(root) || path.resolve(p) === path.resolve(root)) {
    throw new Error(`refused: ${p} is not directly inside ${root}`);
  }
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch (e) {
    if (e.code !== 'EACCES' && e.code !== 'EPERM') throw e;
    openFolders(p);
    fs.rmSync(p, { recursive: true, force: true });
  }
}

module.exports = { shmSweep, removeEntry, KEEP_LIST, DAY_MS };
