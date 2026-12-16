'use strict';

// What must be left alone even when its name and age say it could go (FF-7 of the scratch cleaner): anything a process is using, a git
// worktree some repo lists, and a mount point. Reads only. When the worktree lists cannot be read, the caller is told (it throws), so that
// nothing is removed on a guess.

const fs = require('fs');
const path = require('path');

const PATH_IN_TEXT = /\/[^\s:=,"'\0]+/g;

const readOr = (fn, otherwise) => {
  try {
    return fn();
  } catch {
    return otherwise;
  }
};

// Every absolute path some process refers to: its folder, root and program, its open and mapped files, the paths on its command line and in
// its environment, and the unix sockets that are bound. A process of another user that may not be read is skipped.
function pathsInUse(procDir = '/proc') {
  const found = new Set();
  const add = (p) => { if (typeof p === 'string' && p.startsWith('/')) found.add(p.replace(/ \(deleted\)$/, '')); };
  const link = (p) => add(readOr(() => fs.readlinkSync(p), null));
  for (const pid of fs.readdirSync(procDir)) {
    if (!/^\d+$/.test(pid)) continue;
    const dir = path.join(procDir, pid);
    for (const name of ['cwd', 'root', 'exe']) link(path.join(dir, name));
    for (const fd of readOr(() => fs.readdirSync(path.join(dir, 'fd')), [])) link(path.join(dir, 'fd', fd));
    for (const line of readOr(() => fs.readFileSync(path.join(dir, 'maps'), 'utf8'), '').split('\n')) {
      const at = line.indexOf('/');
      if (at >= 0) add(line.slice(at));
    }
    for (const name of ['cmdline', 'environ']) {
      for (const match of readOr(() => fs.readFileSync(path.join(dir, name), 'utf8'), '').match(PATH_IN_TEXT) || []) add(path.resolve(match));
    }
  }
  for (const line of readOr(() => fs.readFileSync(path.join(procDir, 'net', 'unix'), 'utf8'), '').split('\n')) {
    const at = line.indexOf('/');
    if (at >= 0) add(line.slice(at));
  }
  return found;
}

// The repos whose worktree lists are read: the registered ones, every git folder beside a registered one, and the `extra` ones (on their own:
// the sweeper's own checkout may sit in a scratch folder with tens of thousands of neighbours).
function repoFolders(projectsFile, extra = []) {
  const projects = readOr(() => JSON.parse(fs.readFileSync(projectsFile, 'utf8')), []);
  const registered = projects.flatMap((p) => [p.repoRoot, p.applyRepoRoot]).filter(Boolean);
  const all = new Set([...extra, ...registered]);
  for (const parent of new Set(registered.map((r) => path.dirname(r)))) {
    for (const name of readOr(() => fs.readdirSync(parent), [])) all.add(path.join(parent, name));
  }
  return [...all].filter((dir) => readOr(() => fs.statSync(path.join(dir, '.git')).isDirectory(), false));
}

// Every worktree folder listed in <repo>/.git/worktrees/*/gitdir. A list that exists but cannot be read throws.
function listedWorktrees(repos) {
  const found = new Set();
  const ifThere = (fn, otherwise) => {
    try {
      return fn();
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return otherwise;
      throw e;
    }
  };
  for (const repo of repos) {
    const listDir = path.join(repo, '.git', 'worktrees');
    for (const name of ifThere(() => fs.readdirSync(listDir), [])) {
      const gitdir = ifThere(() => fs.readFileSync(path.join(listDir, name, 'gitdir'), 'utf8').trim(), '');
      if (!gitdir) continue;
      const folder = path.dirname(path.resolve(listDir, name, gitdir));
      found.add(folder);
      found.add(readOr(() => fs.realpathSync(folder), folder));
    }
  }
  return found;
}

function mountPoints(mountsFile = '/proc/mounts') {
  return new Set(readOr(() => fs.readFileSync(mountsFile, 'utf8'), '').split('\n')
    .map((line) => (line.split(' ')[1] || '').replace(/\\040/g, ' ')).filter(Boolean));
}

// The names of the top-level entries of `root` that hold, or are, one of the paths.
function topNames(root, paths) {
  const names = new Set();
  for (const base of new Set([path.resolve(root), readOr(() => fs.realpathSync(root), path.resolve(root))])) {
    for (const p of paths) {
      if (p.startsWith(base + path.sep)) names.add(p.slice(base.length + 1).split(path.sep)[0]);
    }
  }
  return names;
}

// A folder that is itself a linked worktree of a repo that still has it (its ".git" is a file naming an existing folder).
function isLiveWorktree(folder) {
  const text = readOr(() => fs.readFileSync(path.join(folder, '.git'), 'utf8'), '');
  const match = /^gitdir: (.+)$/m.exec(text);
  return Boolean(match) && fs.existsSync(path.resolve(folder, match[1].trim()));
}

module.exports = { pathsInUse, repoFolders, listedWorktrees, mountPoints, topNames, isLiveWorktree };
