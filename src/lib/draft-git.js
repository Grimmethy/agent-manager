'use strict';

// One way to run git on the host in a folder a draft has written (2026-12-30). A draft can rewrite the worktree's .git file, the commondir file of its
// git folder, config.worktree and its own index, and each of those can name a program for git to start, outside the sandbox. So the git folder and the
// common folder are recorded when the pipeline CREATES the worktree, taken from the repository the pipeline already knows, and every later call is handed
// them explicitly. Hooks, fsmonitor, external diff, textconv, nested repositories and any filter set in the worktree's own config are off. Filters in
// the main repository's or the owner's config stay: a draft cannot write those, and a repository using Git LFS needs them.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const known = new Map();   // real worktree folder -> { gitDir, commonDir, own }

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// The worktree's own settings file as it is on disk. No file reads as empty: neither names a program, and the drafting sandbox (src/sandbox.js) creates an empty one
// before every command. Anything that is not a plain file is never equal to a recorded one.
const ownSettings = (gitDir) => {
  const file = path.join(gitDir, 'config.worktree');
  let stat;
  try { stat = fs.lstatSync(file); } catch { return ''; }
  return stat.isFile() ? fs.readFileSync(file, 'utf8') : 'not a plain file';
};

// Call right after `git worktree add`, before any draft code runs (`finished`: a draft has already run there, so only an empty settings file is accepted). false when the repository does not list this folder as its worktree.
function registerDraftWorktree(repoRoot, worktreeDir, { finished = false } = {}) {
  const commonDir = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const root = real(worktreeDir);
  const dotGit = path.join(root, '.git');
  let names = [];
  try { names = fs.readdirSync(path.join(commonDir, 'worktrees')); } catch { return false; }
  for (const name of names) {
    const gitDir = path.join(commonDir, 'worktrees', name);
    let back;
    try { back = fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim(); } catch { continue; }
    const listed = path.resolve(gitDir, back);
    if (path.basename(listed) === '.git' && real(path.dirname(listed)) === root) {
      known.set(root, { gitDir, commonDir, own: finished ? '' : ownSettings(gitDir) });
      return path.join(root, '.git') === dotGit;
    }
  }
  return false;
}

function lookup(cwd) {
  for (let dir = real(cwd); ; dir = path.dirname(dir)) {
    const entry = known.get(dir);
    if (entry) return { ...entry, workTree: dir };
    if (path.dirname(dir) === dir) return null;
  }
}

// -> { args, env } for `git <args>` in cwd. A folder that was never registered is returned unchanged.
function draftGitCall(args, cwd, env = process.env) {
  const wt = cwd ? lookup(cwd) : null;
  if (!wt) return { args, env };
  // config.worktree can name a program in more ways than a list of switches covers (a filter name holding "=", a promisor remote fetched for a
  // missing object). The pipeline writes nothing there after creation, so any change means the draft did: run no git at all.
  if (ownSettings(wt.gitDir) !== wt.own) throw new Error('the draft changed the settings of its worktree; git is not run over it');
  const pinned = { ...env, GIT_DIR: wt.gitDir, GIT_COMMON_DIR: wt.commonDir, GIT_WORK_TREE: wt.workTree };
  delete pinned.GIT_EXTERNAL_DIFF;
  const off = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0'];
  let scoped = '';
  try {
    scoped = execFileSync('git', ['config', '--show-scope', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'], { cwd: wt.workTree, env: pinned, encoding: 'utf8' });
  } catch { /* exit 1: no filter configured */ }
  for (const line of scoped.split('\n')) {
    const [scope, key] = line.split('\t');
    if (scope === 'worktree' && key) off.push('-c', `${key}=`, '-c', `${key.slice(0, key.lastIndexOf('.'))}.required=false`);
  }
  // add and commit look inside a nested repository listed in the index, with that repository's own config, and no flag stops it. A worktree has
  // none of its own (submodules are not checked out there), so one that is there was made by the draft: refuse.
  // The diff of the staged changes too: with submodules ignored it would leave the whole folder out without a word.
  if (args.includes('add') || args.includes('commit') || args.includes('--cached')) {
    const listed = execFileSync('git', [...off, 'ls-files', '--stage', '-z'], { cwd: wt.workTree, env: pinned, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    for (const entry of listed.split('\0')) {
      const nested = entry.startsWith('160000 ') ? entry.slice(entry.indexOf('\t') + 1) : '';
      if (nested && fs.existsSync(path.join(wt.workTree, nested, '.git'))) throw new Error(`the draft made a repository inside its worktree (${nested}); git is not run over it`);
    }
  }
  const at = args.findIndex((a) => a === 'diff' || a === 'show' || a === 'status' || a === 'log');
  const guarded = [...args];
  if (at >= 0) {
    const flags = args[at] === 'status' ? ['--ignore-submodules=all'] : ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
    guarded.splice(at + 1, 0, ...flags);
  }
  return { args: [...off, ...guarded], env: pinned };
}

module.exports = { registerDraftWorktree, draftGitCall };
