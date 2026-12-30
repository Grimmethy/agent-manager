'use strict';

// groundingSha on the draft record (src/agentic-draft-common.js, runAgenticDraftInWorktree).
// Uses node:test. Each case builds a throwaway bare origin + clone, like the sibling tests.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const { execFileSync } = childProcess;

function makeOriginAndClone(dir) {
  const g = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  const origin = path.join(dir, 'origin.git');
  const clone = path.join(dir, 'grounding-sha-fixture');
  g(['init', '-q', '--bare', '-b', 'main', origin], dir);
  g(['clone', '-q', origin, clone], dir);
  g(['config', 'user.email', 't@t'], clone);
  g(['config', 'user.name', 't'], clone);
  g(['checkout', '-q', '-b', 'main'], clone);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'original\n');
  g(['add', '-A'], clone);
  g(['commit', '-qm', 'init'], clone);
  g(['push', '-q', 'origin', 'main'], clone);
  return clone;
}

const NO_CHANGES = async () => ({ response: 'RESOLUTION: no-changes-needed\nAlready covered: none' });

test('groundingSha equals the worktree HEAD when rev-parse succeeds', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-ok-'));
  try {
    const clone = makeOriginAndClone(dir);
    const expected = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    const task = { id: 'grounding-sha-1', history: [] };
    await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.equal(task.groundingSha, expected);
    assert.equal(task._draftBaseSha, expected, '_draftBaseSha is still set alongside groundingSha');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('groundingSha stays unset when rev-parse HEAD throws, and a stale value is cleared', async () => {
  // Patch execFileSync before the module loads (it destructures it at load time).
  const realExec = childProcess.execFileSync;
  const modPath = require.resolve('./agentic-draft-common.js');
  childProcess.execFileSync = function patched(cmd, args, opts) {
    if (cmd === 'git' && Array.isArray(args) && args.length === 2 && args[0] === 'rev-parse' && args[1] === 'HEAD'
        && opts && typeof opts.cwd === 'string' && opts.cwd.includes('adhoc-worktree')) {
      throw new Error('simulated rev-parse failure');
    }
    return realExec.call(this, cmd, args, opts);
  };
  delete require.cache[modPath];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-fail-'));
  try {
    const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
    const clone = makeOriginAndClone(dir);
    const task = { id: 'grounding-sha-2', history: [], groundingSha: 'stale-sha' };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.ok(out, 'the draft still returns a result');
    assert.equal(task.groundingSha, undefined, 'no groundingSha when the HEAD read fails');
  } finally {
    childProcess.execFileSync = realExec;
    delete require.cache[modPath];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
