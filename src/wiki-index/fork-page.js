'use strict';

// A fork or copy of another project gets one page: its name, its origin and its top folders. Its files are not listed or
// described. The page lives in the state folder, beside the system index that links it: nothing is written into the copy.
//
//   node src/wiki-index/fork-page.js <repo folder>

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const state = require('./state.js');

const git = (repoRoot, args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const forkPagePath = (name, env = process.env) => path.join(state.stateDir(env), 'forks', `${name}.md`);
const forkSlug = (name) => `doc/forks/${name}`;
const plain = (text) => String(text).replace(/[[\]|#\r\n`]/g, ' ').trim();

// The origin's address without any user or token in it, or 'unknown'.
function originOf(repoRoot) {
  const got = git(repoRoot, ['remote', 'get-url', 'origin']);
  const url = got.status === 0 ? got.stdout.trim() : '';
  return url ? url.replace(/^([a-z+]+:\/\/)[^/@]*@/i, '$1') : 'unknown';
}

// -> { ok: true, name, path, origin, folders } | { ok: false, reason }
function forkPage(repoRoot, options = {}) {
  const env = options.env || process.env;
  const name = state.repoNameFor(repoRoot);
  try {
    if (!fs.statSync(repoRoot).isDirectory()) throw new Error('it is not a folder');
    const origin = originOf(repoRoot);
    const tree = git(repoRoot, ['ls-tree', '--name-only', '-d', '-z', 'HEAD']);
    const folders = tree.status === 0 ? tree.stdout.split('\0').filter(Boolean) : [];
    const lines = [`# ${name}: a fork or copy`, '', 'Its files are not listed here.', '', `- Origin: ${plain(origin)}`, '', '## Top folders', '',
      ...(folders.length ? folders.map((f) => `- ${plain(f)}/`) : ['- none that git can list'])];
    state.writeText(forkPagePath(name, env), `${lines.join('\n')}\n`);
    return { ok: true, name, path: forkPagePath(name, env), origin, folders };
  } catch (e) {
    return { ok: false, reason: `the fork page of ${name} was not written: ${e.message}` };
  }
}

module.exports = { forkPage, forkPagePath, forkSlug };

if (require.main === module) {
  const out = forkPage(path.resolve(process.argv[2] || '.'));
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = out.ok ? 0 : 1;
}
