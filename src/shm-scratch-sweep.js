'use strict';

// Pure sweep planner for top-level /dev/shm scratch entries.
//
// shmSweep() lists the top-level entries of `root` and returns the candidates that may be removed.
// It deletes nothing and has no timer: the caller decides when to run it and what to do with the result.
//
// Owner rule: only entries owned by `uid`, not symlinks, not on the keep list, and strictly older than one day.

const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;

// Names that must never be swept. Single source of truth for the sweep.
const KEEP_LIST = Object.freeze([
  'agent-manager-queue-cache',
  'agent-manager-fetch-stamps',
  // extension slot: append future keep-list names here
]);

// root: directory to scan (e.g. /dev/shm). now: ms timestamp. uid: owner to match. keepList: names to skip (replaces KEEP_LIST when given).
function shmSweep({ root, now = Date.now(), uid = process.getuid(), keepList = KEEP_LIST } = {}) {
  const entries = [];
  const names = fs.readdirSync(root).sort();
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
    if (keepList.includes(name)) continue;
    if (st.mtimeMs >= now - DAY_MS) continue;
    entries.push({ path: p, mtime: st.mtimeMs, size: st.size });
  }
  return { entries, removed: [] };
}

module.exports = { shmSweep, KEEP_LIST, DAY_MS };
