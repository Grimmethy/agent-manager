'use strict';

// The folders and files of this machine outside its repos, for the wiki index. A list other steps read; wiring it into the index
// pages is a later step of the same feature.
//
// The root folders come only from this machine's local config (src/wiki-index/cloud.js configPath), under the key machineRoots:
//   { machineRoots: [absolute folder, ...], machineLeaveOut: [absolute folder or plain folder name, ...] }
// machineLeaveOut (optional, no list in the code): an absolute path leaves out that folder, a plain name leaves out every folder of that name. The walk
// does not enter such a folder and yields one `left-out` entry for it. Unset leaves out nothing.
// Nothing is skipped silently: a missing root is `root-missing`, a folder that cannot be read is `unreadable` with its reason.
// A repo (a folder holding .git, or a registered repo) is ONE `repo` entry pointing to its own map; it is not entered.
// Links are never followed (`link`); a folder reached twice by device and inode (a bind mount) ends as `loop`.
// The walk streams with opendir, one pass per call, no timer. It lowers CPU and disk priority once at the start.
//
// Entries: { kind: root-missing|unreadable|dir|file|repo|link|loop|left-out|other|priority-unset, path, ... }

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { configPath } = require('./cloud.js');
const { mayDescribeContents } = require('./machine-secrets.js');
const state = require('./state.js');

const DEFAULT_MAP_REL = 'docs/agents/codebase-map.md';

function mapRel() {
  try { return require('../codebase-map-check.js').MAP_REL || DEFAULT_MAP_REL; } catch { return DEFAULT_MAP_REL; }
}

// -> the absolute root folders named in the local config; [] when there is no config or it is unusable (with a warning).
function machineRoots(env = process.env) {
  const file = configPath(env);
  let listed;
  try {
    listed = JSON.parse(fs.readFileSync(file, 'utf8')).machineRoots;
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`wiki-index: ${file} cannot be read, so no machine roots are listed: ${e.message}`);
    return [];
  }
  if (listed === undefined) return [];
  if (!Array.isArray(listed)) {
    console.warn(`wiki-index: machineRoots in ${file} is not a list, so no machine roots are listed`);
    return [];
  }
  return listed.filter((p) => typeof p === 'string' && path.isAbsolute(p));
}

const isUnder = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

// -> { names: Set, paths: [folder], bad: [text of each entry that cannot be used] } from machineLeaveOut in the local config.
function machineLeaveOut(env = process.env) {
  const out = { names: new Set(), paths: [], bad: [] };
  const file = configPath(env);
  let listed;
  try {
    listed = JSON.parse(fs.readFileSync(file, 'utf8')).machineLeaveOut;
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`wiki-index: ${file} cannot be read, so no folder is left out: ${e.message}`);
    return out;
  }
  if (listed === undefined) return out;
  if (!Array.isArray(listed)) out.bad.push(JSON.stringify(listed));
  for (const e of Array.isArray(listed) ? listed : []) {
    if (typeof e === 'string' && path.isAbsolute(e)) {
      const p = path.resolve(e);
      out.paths.push(...new Set([p, state.realOf(p)]));
    } else if (typeof e === 'string' && e && e !== '.' && e !== '..' && !e.includes('/')) {
      out.names.add(e);
    } else out.bad.push(JSON.stringify(e));
  }
  if (out.bad.length) console.warn(`wiki-index: machineLeaveOut in ${file} has entries that are neither an absolute path nor a plain folder name, not used: ${out.bad.join(', ').slice(0, 300)}`);
  return out;
}

const leaves = (leave, dir, real) => leave.names.has(path.basename(dir)) || leave.paths.some((l) => isUnder(dir, l) || isUnder(real, l));

// For one folder asked for on its own: is it, or a folder between it and its machine root, left out?
function isLeftOut(folder, env = process.env) {
  const leave = machineLeaveOut(env);
  if (!leave.names.size && !leave.paths.length) return false;
  const start = path.resolve(folder);
  if (leaves(leave, start, state.realOf(start))) return true;
  const root = machineRoots(env).map((r) => path.resolve(r)).filter((r) => isUnder(start, r)).sort((a, b) => b.length - a.length)[0];
  if (!root) return false;
  for (let p = start; p !== root && p !== path.dirname(p);) {
    p = path.dirname(p);
    if (leave.names.has(path.basename(p))) return true;
  }
  return false;
}

// One call at the start: idle CPU priority and the idle disk class. -> [{ kind: 'priority-unset', path: '', reason }] for what failed.
async function lowerDiskPriority(options = {}) {
  const setPriority = options.setPriority || os.setPriority;
  const run = options.execFile || execFile;
  const pid = options.pid || process.pid;
  const notes = [];
  try {
    setPriority(0, 19);
  } catch (e) {
    notes.push({ kind: 'priority-unset', path: '', reason: `cpu priority: ${e.message}` });
  }
  await new Promise((resolve) => {
    try {
      run('ionice', ['-c3', '-p', String(pid)], (err) => {
        if (err) notes.push({ kind: 'priority-unset', path: '', reason: `disk priority: ${err.code || err.message}` });
        resolve();
      });
    } catch (e) {
      notes.push({ kind: 'priority-unset', path: '', reason: `disk priority: ${e.message}` });
      resolve();
    }
  });
  return notes;
}

// options: { env?, roots?, repoRoots?, priority? ({ setPriority, execFile } stubs, or false to skip) }
async function* walkMachine(options = {}) {
  const env = options.env || process.env;
  const roots = options.roots || machineRoots(env);
  let repoList = options.repoRoots;
  if (!repoList) {
    try { repoList = state.registeredRepos(env).map((r) => r.repoRoot); } catch { repoList = []; }
  }
  const repos = new Set(repoList.map((p) => state.realOf(p)));
  const rel = mapRel();
  const leave = machineLeaveOut(env);

  if (options.priority !== false) {
    for (const note of await lowerDiskPriority(options.priority || {})) yield note;
  }

  const seen = new Set(); // dev:ino of folders only
  for (const root of roots) {
    let top;
    try {
      top = await fs.promises.stat(root);
    } catch (e) {
      yield e.code === 'ENOENT' || e.code === 'ENOTDIR' ? { kind: 'root-missing', path: root } : { kind: 'unreadable', path: root, reason: e.code || e.message };
      continue;
    }
    if (!top.isDirectory()) {
      yield { kind: 'file', path: root, size: top.size, mtimeMs: top.mtimeMs, contentsMayBeDescribed: mayDescribeContents(root).mayDescribe };
      continue;
    }
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      // Before any look at the folder: a left-out folder is not entered.
      const real = state.realOf(dir);
      if (leaves(leave, dir, real)) { yield { kind: 'left-out', path: dir }; continue; }
      let st;
      try {
        st = await fs.promises.stat(dir);
      } catch (e) {
        yield { kind: 'unreadable', path: dir, reason: e.code || e.message };
        continue;
      }
      const id = `${st.dev}:${st.ino}`;
      if (seen.has(id)) { yield { kind: 'loop', path: dir }; continue; }
      seen.add(id);

      let isRepo = repos.has(real);
      if (!isRepo) {
        try { await fs.promises.lstat(path.join(dir, '.git')); isRepo = true; } catch { /* no .git */ }
      }
      if (isRepo) { yield { kind: 'repo', path: dir, map: path.join(dir, rel), mtimeMs: st.mtimeMs }; continue; }

      yield { kind: 'dir', path: dir, mtimeMs: st.mtimeMs };
      let handle;
      try {
        handle = await fs.promises.opendir(dir);
      } catch (e) {
        yield { kind: 'unreadable', path: dir, reason: e.code || e.message };
        continue;
      }
      try {
        for await (const ent of handle) {
          const full = path.join(dir, ent.name);
          if (ent.isSymbolicLink()) { yield { kind: 'link', path: full }; continue; }
          if (ent.isDirectory()) { stack.push(full); continue; }
          try {
            const f = await fs.promises.lstat(full);
            yield ent.isFile()
              ? { kind: 'file', path: full, size: f.size, mtimeMs: f.mtimeMs, contentsMayBeDescribed: mayDescribeContents(full).mayDescribe }
              : { kind: 'other', path: full, size: f.size, mtimeMs: f.mtimeMs };
          } catch (e) {
            yield { kind: 'unreadable', path: full, reason: e.code || e.message };
          }
        }
      } catch (e) {
        yield { kind: 'unreadable', path: dir, reason: e.code || e.message };
      }
    }
  }
}

module.exports = { walkMachine, machineRoots, machineLeaveOut, isLeftOut, lowerDiskPriority };
