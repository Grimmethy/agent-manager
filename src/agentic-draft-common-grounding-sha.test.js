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

test('groundingSha is the worktree HEAD (the recorded commit), not the repoRoot HEAD', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-src-'));
  try {
    const clone = makeOriginAndClone(dir);
    const recorded = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    // Advance the repoRoot HEAD past the recorded commit.
    fs.writeFileSync(path.join(clone, 'a.txt'), 'second\n');
    execFileSync('git', ['commit', '-qam', 'second'], { cwd: clone, stdio: 'ignore' });
    const repoHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    assert.notEqual(repoHead, recorded, 'fixture: repoRoot HEAD moved past the recorded commit');
    const task = { id: 'grounding-sha-3', history: [], groundingSha: recorded };
    await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.equal(task.groundingSha, recorded, 'groundingSha comes from the worktree built at the recorded commit');
    assert.notEqual(task.groundingSha, repoHead, 'groundingSha must not be read from the repoRoot HEAD');
    assert.equal(task._draftBaseSha, recorded);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('groundingSha is written to the draft record on the model-returns-changes path too', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-chg-'));
  try {
    const clone = makeOriginAndClone(dir);
    const expected = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    const task = { id: 'grounding-sha-4', history: [] };
    const CHANGES = async () => ({ response: 'RESOLUTION: implemented\nAdded a note to a.txt.' });
    await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: CHANGES });
    assert.equal(task.groundingSha, expected, 'groundingSha is recorded before the model runs, not only on the no-changes branch');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a blank recorded groundingSha is not a grounding error: the draft falls back to the origin base', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-blank-'));
  try {
    const clone = makeOriginAndClone(dir);
    const expected = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    const task = { id: 'grounding-sha-5', history: [], groundingSha: '   ' };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.notEqual(out.succeeded, false, 'a whitespace-only sha must not refuse the draft');
    assert.equal(task.groundingSha, expected, 'the origin base is used and its HEAD is recorded');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a non-string recorded groundingSha is ignored: the draft falls back to the origin base', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-nonstr-'));
  try {
    const clone = makeOriginAndClone(dir);
    const expected = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    const task = { id: 'grounding-sha-6', history: [], groundingSha: 12345 };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.notEqual(out.succeeded, false, 'a non-string sha must not refuse the draft');
    assert.equal(task.groundingSha, expected, 'the origin base is used and its HEAD is recorded');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a recorded tree sha is refused as a grounding error, since ^{commit} rejects a tree', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-tree-'));
  try {
    const clone = makeOriginAndClone(dir);
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: clone, encoding: 'utf8' }).trim();
    const task = { id: 'grounding-sha-7', history: [], groundingSha: tree };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.equal(out.succeeded, false, 'a tree sha is not a commit to ground on');
    assert.match(out.reason, /grounding error/);
    assert.equal(task.groundingSha, undefined, 'the refused sha does not survive the run');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a recorded sha that is not in the repository is refused as a grounding error', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-unknown-'));
  try {
    const clone = makeOriginAndClone(dir);
    const task = { id: 'grounding-sha-8', history: [], groundingSha: 'deadbeef'.repeat(5) };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.equal(out.succeeded, false, 'an unknown commit refuses the draft');
    assert.match(out.reason, /grounding error/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
