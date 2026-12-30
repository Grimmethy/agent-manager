'use strict';
require('./test-tmp-cleanup');

// A draft worktree of a repo whose node_modules links to a sibling checkout: the draft shell must be given that checkout's code, read-only.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runBashTool } = require('./local-tool-fs-tools.js');

function world() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'draft-deps-')));
  const core = path.join(base, 'core');
  const main = path.join(base, 'plugin');
  const worktree = path.join(base, 'wt');
  fs.mkdirSync(path.join(core, 'src'), { recursive: true });
  fs.writeFileSync(path.join(core, 'secret.env'), 'x');
  fs.mkdirSync(path.join(main, 'node_modules'), { recursive: true });
  fs.symlinkSync('../../core', path.join(main, 'node_modules', 'core'));
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'wt'), { recursive: true });
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
  return { base, core, main, worktree };
}

function bindsFor(w, registeredRoots, readOnly = false) {
  let seen = null;
  const sandboxWrap = (bin, argv, opts) => { seen = opts.readOnlyBinds; return { available: false }; };
  runBashTool([w.worktree], { command: 'true', readOnly, sandboxWrap, registeredRoots });
  assert.ok(seen, 'the shell was wrapped');
  return seen.filter((p) => p.startsWith(w.base));
}

test('a draft shell gets the linked checkout\'s code, and nothing else of it', () => {
  const w = world();
  assert.deepStrictEqual(bindsFor(w, [w.main]), [path.join(w.core, 'src')]);
});

test('nothing is added when the main checkout is not a registered root', () => {
  const w = world();
  assert.deepStrictEqual(bindsFor(w, []), []);
});

test('a link the draft makes in its own node_modules adds nothing', () => {
  const w = world();
  const other = path.join(w.base, 'other');
  fs.mkdirSync(path.join(other, 'src'), { recursive: true });
  fs.mkdirSync(path.join(w.worktree, 'node_modules'));
  fs.symlinkSync(other, path.join(w.worktree, 'node_modules', 'planted'));
  assert.deepStrictEqual(bindsFor(w, [w.main]), [path.join(w.core, 'src')]);
});
