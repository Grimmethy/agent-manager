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

// Commit in the clone without pushing, so the commit exists only locally.
function commitLocalOnly(clone, name, text) {
  const g = (args) => execFileSync('git', args, { cwd: clone, stdio: 'ignore' });
  fs.writeFileSync(path.join(clone, name), text);
  g(['add', '-A']);
  g(['commit', '-qm', `add ${name}`]);
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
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

test('groundingSha is the local grounded commit, not the pushed main, when that commit is local only', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-local-'));
  try {
    const clone = makeOriginAndClone(dir);
    const pushed = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    const local = commitLocalOnly(clone, 'b.txt', 'local only\n');
    assert.notEqual(local, pushed, 'the fixture has a local commit that is not pushed');
    const task = { id: 'grounding-sha-3', history: [], groundingSha: local };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.ok(out, 'the draft returns a result');
    assert.notEqual(out.succeeded, false, 'the grounded draft is not refused');
    assert.equal(task.groundingSha, local, 'groundingSha is the local commit the draft was grounded on');
    assert.notEqual(task.groundingSha, pushed, 'groundingSha is not the pushed main sha');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a stale recorded groundingSha that is valid is replaced by the worktree HEAD on a successful draft', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-stale-ok-'));
  try {
    const clone = makeOriginAndClone(dir);
    const oldSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    // Advance origin/main past the old sha, so the unrecorded base would differ from it.
    const g = (args) => execFileSync('git', args, { cwd: clone, stdio: 'ignore' });
    fs.writeFileSync(path.join(clone, 'b.txt'), 'newer\n');
    g(['add', '-A']);
    g(['commit', '-qm', 'newer']);
    g(['push', '-q', 'origin', 'main']);
    const task = { id: 'grounding-sha-4', history: [], groundingSha: oldSha };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.ok(out, 'the draft returns a result');
    assert.equal(task.groundingSha, oldSha, 'the recorded sha is the grounding base and is written back as the HEAD');
    assert.notEqual(out.succeeded, false, 'the draft succeeds');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an unresolvable stale groundingSha is cleared when the grounding fails', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-bad-'));
  try {
    const clone = makeOriginAndClone(dir);
    const task = { id: 'grounding-sha-5', history: [], groundingSha: 'stale-sha' };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.equal(out.succeeded, false, 'an ungroundable sha refuses the draft');
    assert.match(out.reason, /grounding error/);
    assert.equal(task.groundingSha, undefined, 'the stale value does not survive the run');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('groundingSha stays unset when rev-parse HEAD throws, and a stale value is cleared', async () => {
  // Patch execFileSync before the module loads (it destructures it at load time).
  const realExec = childProcess.execFileSync;
  const modPath = require.resolve('./agentic-draft-common.js');
  let fired = 0;
  childProcess.execFileSync = function patched(cmd, args, opts) {
    if (cmd === 'git' && Array.isArray(args) && args.length === 2 && args[0] === 'rev-parse' && args[1] === 'HEAD'
        && opts && typeof opts.cwd === 'string' && opts.cwd.includes('adhoc-worktree')) {
      fired += 1;
      throw new Error('simulated rev-parse failure');
    }
    return realExec.call(this, cmd, args, opts);
  };
  delete require.cache[modPath];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-sha-fail-'));
  try {
    const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
    const clone = makeOriginAndClone(dir);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone, encoding: 'utf8' }).trim();
    const task = { id: 'grounding-sha-2', history: [], groundingSha: head };
    const out = await runAgenticDraftInWorktree(task, { repoRoot: clone, modelLabel: 'm', runInWorktree: NO_CHANGES });
    assert.ok(out, 'the draft still returns a result');
    assert.ok(fired >= 1, 'the simulated rev-parse failure was triggered at least once');
    assert.equal(task.groundingSha, undefined, 'no groundingSha when the HEAD read fails');
  } finally {
    childProcess.execFileSync = realExec;
    delete require.cache[modPath];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
