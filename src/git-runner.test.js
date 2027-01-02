'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for git-runner.js's REAL adapter (createRealGitRunner), run against a real
// throwaway git repo + bare "origin" in a temp dir -- never against this package's own
// repo. createFakeGitRunner is exercised elsewhere (apply-task.test.js) since it's a pure
// call-log with no real git involved, but the real adapter itself had zero coverage until
// now, despite being the single highest-consequence path in this package: resetToMain()'s
// `git reset --hard` has silently destroyed real uncommitted work twice in one session
// (see docs/pipeline-incident-2026-07-19.md and its 2026-07-21 repeat). This file exists
// specifically to prove the auto-stash safeguard added for the second incident actually
// works against real git, not just that it reads correctly.
//
// Run: node --test src/git-runner.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { createRealGitRunner, detectDefaultBranch } = require('./git-runner.js');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

// Real bare "origin" + a real clone, with one committed file -- the minimum real-git
// fixture resetToMain() actually needs (a fetchable origin/<branch> ref to reset onto).
function makeRepoWithOrigin() {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-origin-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-repo-'));
  git(['init', '--bare', '-b', 'main', bareDir]);
  git(['clone', bareDir, repoDir]);
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);
  // These tests assert on exact file content round-tripping through stash/checkout --
  // Windows git's core.autocrlf otherwise silently rewrites LF to CRLF on checkout,
  // which is real git behavior but irrelevant noise for what's being verified here.
  git(['config', 'core.autocrlf', 'false'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'init'], repoDir);
  git(['push', 'origin', 'main'], repoDir);
  return { bareDir, repoDir };
}

test('detectDefaultBranch resolves the real default branch from origin refs', () => {
  const { repoDir } = makeRepoWithOrigin();
  assert.equal(detectDefaultBranch(repoDir), 'main');
});

test('resetToMain resets a clean working tree onto origin with no stash created', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);

  runner.resetToMain();

  const stashList = git(['stash', 'list'], repoDir);
  assert.equal(stashList.trim(), '');
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1\n');
});

// 2026-09-14: resetToMain() now pops the auto-stash right back onto the tree after the
// hard reset (see git-runner.js's own header on doResetToMain for why this is safe --
// the dedicated apply worktree it runs against in production is never interactively
// edited, so there's no live human WIP an auto-pop could clobber). These two tests used
// to assert the OLD "stash and never restore" behavior (manually popping themselves at
// the end just to prove the content wasn't destroyed); they now assert the real
// round-trip the fix provides, and the stash list is empty immediately after
// resetToMain() returns -- no manual pop needed, nothing left behind.
test('resetToMain auto-stashes an uncommitted tracked-file edit, then pops it back (round-trip, not a graveyard)', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);

  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1 + uncommitted local edit\n');

  runner.resetToMain();

  // The destructive reset happened (tree briefly matched origin) AND the edit round-tripped
  // straight back on top of it -- resetToMain() itself is the one place responsible for
  // both halves now, not "reset here, manually pop somewhere else, someday."
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1 + uncommitted local edit\n');

  // Nothing left behind -- no abandoned stash entry for a human to ever discover or lose.
  assert.equal(git(['stash', 'list'], repoDir).trim(), '');
});

test('shared checkout: an untracked file whose path is NOT on origin/main stays in the worktree and is never stashed', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1 + local edit\n');
  fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'new work\n');
  quietly(() => runner.resetToMain());
  assert.equal(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8'), 'new work\n');
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1 + local edit\n');
  assert.equal(git(['stash', 'list'], repoDir).trim(), '');
});

test('shared checkout: an untracked file that origin/main also has is stashed by name, named in the notice, and restored', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const otherClone = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-other-clone-'));
  git(['clone', bareDir, otherClone]);
  git(['config', 'user.email', 'test@example.com'], otherClone);
  git(['config', 'user.name', 'Test'], otherClone);
  fs.writeFileSync(path.join(otherClone, 'notes.txt'), 'origin notes\n');
  git(['add', 'notes.txt'], otherClone);
  git(['commit', '-m', 'add notes on origin'], otherClone);
  git(['push', 'origin', 'main'], otherClone);
  fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'local notes\n');
  const logOutput = [];
  const origError = console.error;
  console.error = (...args) => logOutput.push(args.join(' '));
  try {
    createRealGitRunner(repoDir).resetToMain();
  } finally {
    console.error = origError;
  }
  assert.equal(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8'), 'local notes\n');
  assert.equal(git(['stash', 'list'], repoDir).trim(), '');
  assert.ok(logOutput.some(l => /stashed by name/.test(l) && /notes\.txt/.test(l)), 'notice names notes.txt');
});

test('shared checkout: an untracked file not on origin/main is left in place (no -u used)', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);

  fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'new work in progress\n');

  runner.resetToMain();

  assert.equal(fs.readFileSync(path.join(repoDir, 'untracked.txt'), 'utf8'), 'new work in progress\n');
  assert.equal(git(['stash', 'list'], repoDir).trim(), '');
});

test('resetToMain: fallback on stash timeout preserves work and cleans worktree', (t) => {
  // Its own backup folder: the default one is a fixed folder in /tmp, which is read-only in the merge check and shared with the live runner.
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stash-backup-'));
  const oldBackupDir = process.env.AGENT_MANAGER_STASH_BACKUP_DIR;
  process.env.AGENT_MANAGER_STASH_BACKUP_DIR = backupDir;
  t.after(() => {
    if (oldBackupDir === undefined) delete process.env.AGENT_MANAGER_STASH_BACKUP_DIR; else process.env.AGENT_MANAGER_STASH_BACKUP_DIR = oldBackupDir;
    fs.rmSync(backupDir, { recursive: true, force: true });
  });
  const { repoDir } = makeRepoWithOrigin();
  const fakeExec = (cmd, args, opts) => {
    if (cmd === 'git' && args[0] === 'stash' && args[1] === 'push') {
      const err = new Error('spawnSync git ETIMEDOUT');
      err.code = 'ETIMEDOUT';
      throw err;
    }
    return execFileSync('git', args, opts);
  };
  const runner = createRealGitRunner(repoDir, { exec: fakeExec });

  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1 + local edit\\n');
  fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'new work\\n');

  const logOutput = [];
  const origError = console.error;
  console.error = (...args) => logOutput.push(args.join(' '));
  try {
    runner.resetToMain();
  } finally {
    console.error = origError;
  }

  const fallbackDirs = fs.readdirSync(backupDir).filter(d => d.startsWith('fallback-'));
  assert.ok(fallbackDirs.length > 0, 'a fallback directory was created');
  const fallbackDir = path.join(backupDir, fallbackDirs[fallbackDirs.length - 1]);
  assert.ok(fs.existsSync(path.join(fallbackDir, 'tracked-changes.patch')), 'tracked changes saved to patch');
  assert.ok(fs.existsSync(path.join(fallbackDir, 'untracked-files.txt')), 'untracked files listed');
  const trackedPatch = fs.readFileSync(path.join(fallbackDir, 'tracked-changes.patch'), 'utf8');
  assert.ok(trackedPatch.includes('v1 + local edit'), 'patch contains the tracked edit');
  const untrackedList = fs.readFileSync(path.join(fallbackDir, 'untracked-files.txt'), 'utf8');
  assert.ok(untrackedList.includes('untracked.txt'), 'untracked list includes the file');

  const status = git(['status', '--porcelain'], repoDir);
  assert.equal(status.trim(), '', 'worktree is clean after fallback');

  assert.ok(logOutput.some(l => /fell back to patch\+clean/.test(l)), 'fallback logged');
  assert.ok(logOutput.some(l => /Recover saved work/.test(l)), 'recovery instructions logged');
});

// resetToMain: local-only COMMITS on mainBranch -----------------------------------------
// 2026-08-27, root-caused live: unlike the uncommitted-edit case above (protected by the
// auto-stash since the second 2026-07 incident), a real local COMMIT on mainBranch that
// was never pushed got silently discarded by the plain `git reset --hard
// origin/<mainBranch>` -- confirmed live losing 5 real commits in one incident, including
// a same-day critical fix that had to be recovered from the reflog by hand. resetToMain()
// now pushes mainBranch to origin before the hard reset, so a real commit either survives
// (the common case: local was strictly ahead) or the operation fails loudly instead of
// discarding either side (local and origin had genuinely diverged).

test('resetToMain with the explicit ungated opt-in pushes a local-only commit to origin instead of discarding it', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const savedEnv = process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH;
  process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH = 'true';
  const runner = createRealGitRunner(repoDir);

  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2 -- a real local fix\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'a real local fix, not yet pushed'], repoDir);
  const localCommit = git(['rev-parse', 'HEAD'], repoDir).trim();

  try { runner.resetToMain(); } finally { if (savedEnv === undefined) delete process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH; else process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH = savedEnv; }

  // The commit is not just still present locally -- it actually reached origin, so a
  // FUTURE resetToMain() elsewhere (or a fresh clone) also sees it.
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v2 -- a real local fix\n');
  const originTip = git(['rev-parse', 'main'], bareDir).trim();
  assert.equal(originTip, localCommit);
});
test('gated default: resetToMain does NOT push a local-only commit to origin main -- it rescues it to a branch and resets main', () => {
  delete process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH;
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const originBefore = git(['rev-parse', 'main'], bareDir).trim();
  const runner = createRealGitRunner(repoDir);

  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2 -- a real local fix\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'a real local fix, not yet pushed'], repoDir);
  const localCommit = git(['rev-parse', 'HEAD'], repoDir).trim();

  runner.resetToMain();

  assert.equal(git(['rev-parse', 'main'], bareDir).trim(), originBefore, 'origin main is untouched');
  assert.equal(git(['rev-parse', 'HEAD'], repoDir).trim(), originBefore, 'local main was reset to origin');
  const rescue = git(['branch', '--list', 'agent/rescued-main-*'], repoDir).trim().replace(/^[* ]+/, '');
  assert.ok(rescue, 'a rescue branch exists');
  assert.equal(git(['rev-parse', rescue], repoDir).trim(), localCommit, 'the local commit is preserved on it');
  assert.equal(git(['rev-parse', rescue], bareDir).trim(), localCommit, 'and the rescue BRANCH (not main) was pushed');
});

test('resetToMain throws when origin is configured but its directory is gone', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  fs.rmSync(bareDir, { recursive: true, force: true });
  assert.throws(() => quietly(() => createRealGitRunner(repoDir).resetToMain()), (err) => err instanceof Error && err.message.includes(bareDir));
});

test('a non-lock fetch failure is not retried or paused (throws in under 1000 ms)', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  fs.rmSync(bareDir, { recursive: true, force: true });
  const start = process.hrtime.bigint();
  assert.throws(() => quietly(() => createRealGitRunner(repoDir).resetToMain()));
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(elapsedMs < 1000, `took ${elapsedMs}ms`);
});

test('a removed origin surfaces git own error text, not a reworded message', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  fs.rmSync(bareDir, { recursive: true, force: true });
  assert.throws(() => quietly(() => createRealGitRunner(repoDir).resetToMain()), (err) => /does not appear to be a git repository|Could not read from remote repository/.test(err.message));
});

test('gated default: pushMain refuses outright', () => {
  delete process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH;
  const { repoDir } = makeRepoWithOrigin();
  assert.throws(() => createRealGitRunner(repoDir).pushMain(), /main write refused/);
});


// --- diverged recovery: rescue-then-align (HUB0767) ---------------------------------------
// Every test below runs with a temp HOME + state dir and with fetch/http(s).request
// replaced by throwing guards, so nothing here can ever reach 127.0.0.1:11434 (Ollama).
function withIsolatedEnv(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-home-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-state-'));
  const keys = ['HOME', 'USERPROFILE', 'AGENT_MANAGER_STASH_BACKUP_DIR', 'AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH'];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  const http = require('http');
  const https = require('https');
  const savedNet = { fetch: globalThis.fetch, h: http.request, hs: https.request };
  const blocked = () => { throw new Error('network access is forbidden in git-runner tests'); };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.AGENT_MANAGER_STASH_BACKUP_DIR = path.join(state, 'stash-backup');
  delete process.env.AGENT_MANAGER_ALLOW_UNGATED_MAIN_PUSH;
  globalThis.fetch = blocked;
  http.request = blocked;
  https.request = blocked;
  try {
    return fn({ home, state });
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    globalThis.fetch = savedNet.fetch;
    http.request = savedNet.h;
    https.request = savedNet.hs;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
}

// Local commits a fix while origin independently receives a different commit.
function makeDivergedRepo() {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'local fix\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'local fix'], repoDir);
  const localCommit = git(['rev-parse', 'HEAD'], repoDir).trim();
  const otherClone = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-other-clone-'));
  git(['clone', bareDir, otherClone]);
  git(['config', 'user.email', 'test@example.com'], otherClone);
  git(['config', 'user.name', 'Test'], otherClone);
  fs.writeFileSync(path.join(otherClone, 'tracked.txt'), 'someone else\'s change\n');
  git(['commit', '-am', 'a different change pushed independently'], otherClone);
  git(['push', 'origin', 'main'], otherClone);
  return { bareDir, repoDir, localCommit };
}

function rescueBranches(repoDir) {
  return git(['branch', '--list', 'agent/rescued-main-*'], repoDir)
    .split('\n').map(l => l.replace(/^[* +]+/, '').trim()).filter(Boolean);
}

function quietly(fn) {
  const orig = console.error;
  console.error = () => {};
  try { return fn(); } finally { console.error = orig; }
}

test('diverged: resetToMain rescues the local-only commit to a branch, then aligns main to origin/main', () => {
  withIsolatedEnv(() => {
    const { repoDir, localCommit } = makeDivergedRepo();
    const runner = createRealGitRunner(repoDir);

    assert.doesNotThrow(() => quietly(() => runner.resetToMain()));

    const originMain = git(['rev-parse', 'origin/main'], repoDir).trim();
    assert.equal(git(['rev-parse', 'main'], repoDir).trim(), originMain, 'local main equals origin/main');
    const branches = rescueBranches(repoDir);
    assert.equal(branches.length, 1, 'exactly one rescue branch');
    assert.equal(git(['rev-parse', branches[0]], repoDir).trim(), localCommit);
    assert.doesNotThrow(() => git(['merge-base', '--is-ancestor', localCommit, branches[0]], repoDir));
    assert.equal(git(['rev-list', 'origin/main..main'], repoDir).trim(), '', 'nothing on main that origin lacks');
    assert.equal(git(['stash', 'list'], repoDir).trim(), '');
  });
});

test('diverged: when the rescue branch cannot be created, resetToMain throws and local main keeps the local commit', () => {
  withIsolatedEnv(() => {
    const { repoDir, localCommit } = makeDivergedRepo();
    // Deterministic failure: the exec stub rejects rescue-branch creation (no clock reliance).
    const failingExec = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'branch' && String(args[1]).startsWith('agent/rescued-main-')) {
        throw new Error('fatal: cannot lock ref (simulated ref conflict)');
      }
      return execFileSync(cmd, args, opts);
    };
    const runner = createRealGitRunner(repoDir, { exec: failingExec });

    assert.throws(() => quietly(() => runner.resetToMain()), /diverged/);

    assert.equal(git(['rev-parse', 'main'], repoDir).trim(), localCommit, 'main was not reset away');
    assert.deepEqual(rescueBranches(repoDir), [], 'no rescue branch was created');
  });
});

test('diverged: a rescue-branch name collision gets a unique suffix and nothing is overwritten', () => {
  withIsolatedEnv(() => {
    const { repoDir, localCommit } = makeDivergedRepo();
    let collided = null;
    // Deterministic collision: report the first candidate name as already existing.
    const collidingExec = (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'rev-parse' && args.includes('--verify') &&
          String(args[args.length - 1]).startsWith('refs/heads/agent/rescued-main-') && !collided) {
        collided = String(args[args.length - 1]).replace('refs/heads/', '');
        return '';
      }
      return execFileSync(cmd, args, opts);
    };
    const runner = createRealGitRunner(repoDir, { exec: collidingExec });

    assert.doesNotThrow(() => quietly(() => runner.resetToMain()));

    assert.ok(collided, 'collision path was exercised');
    const branches = rescueBranches(repoDir);
    assert.equal(branches.length, 1);
    assert.notEqual(branches[0], collided);
    assert.ok(branches[0].startsWith(`${collided}-`), 'suffix appended to the colliding name');
    assert.equal(git(['rev-parse', branches[0]], repoDir).trim(), localCommit);
    assert.equal(git(['rev-parse', 'main'], repoDir).trim(), git(['rev-parse', 'origin/main'], repoDir).trim());
  });
});

test('ahead-only regression: a strictly-ahead local main is rescued (never pushed to origin main) and aligned', () => {
  withIsolatedEnv(() => {
    const { bareDir, repoDir } = makeRepoWithOrigin();
    const originBefore = git(['rev-parse', 'main'], bareDir).trim();
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2 ahead only\n');
    git(['commit', '-am', 'ahead-only local commit'], repoDir);
    const localCommit = git(['rev-parse', 'HEAD'], repoDir).trim();
    const runner = createRealGitRunner(repoDir);

    assert.doesNotThrow(() => quietly(() => runner.resetToMain()));

    assert.equal(git(['rev-parse', 'main'], bareDir).trim(), originBefore, 'origin main untouched');
    assert.equal(git(['rev-parse', 'main'], repoDir).trim(), originBefore, 'local main aligned');
    assert.equal(git(['rev-list', 'origin/main..main'], repoDir).trim(), '');
    const branches = rescueBranches(repoDir);
    assert.equal(branches.length, 1);
    assert.equal(git(['rev-parse', branches[0]], repoDir).trim(), localCommit);
  });
});

test('resetToMain fast-forwards when local is simply behind origin (an out-of-band push to master)', () => {
  // Regression: resetToMain() used to `git push origin main:main` unconditionally, which a
  // strictly-behind local fails with a non-fast-forward rejection -- and the catch then
  // mislabeled it "genuinely diverged" and threw, wedging the apply loop crash-looping.
  // A behind local has nothing to preserve; it should just reset forward. (Confirmed live
  // 2026-09-01 after pushing a fix straight to origin/master out of band.)
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);

  // Someone pushes a new commit straight to origin/main; this clone knows nothing of it.
  const otherClone = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-other-clone-'));
  git(['clone', bareDir, otherClone]);
  git(['config', 'user.email', 'test@example.com'], otherClone);
  git(['config', 'user.name', 'Test'], otherClone);
  fs.writeFileSync(path.join(otherClone, 'tracked.txt'), 'v2 pushed out of band\n');
  git(['commit', '-am', 'out-of-band push straight to master'], otherClone);
  git(['push', 'origin', 'main'], otherClone);
  const originTip = git(['rev-parse', 'main'], bareDir).trim();

  assert.doesNotThrow(() => runner.resetToMain());

  assert.equal(git(['rev-parse', 'HEAD'], repoDir).trim(), originTip);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v2 pushed out of band\n');
  assert.equal(git(['stash', 'list'], repoDir).trim(), '');
});

// 2026-09-14: with a genuinely clean starting tree (nothing to stash, nothing to pop
// back), resetToMain() still lands cleanly on the default branch with an empty status --
// the dirty-starting-tree case is covered separately above and, since the auto-pop fix,
// deliberately does NOT end with an empty status (the popped edit is a real modification
// again, not silently discarded).
test('resetToMain lands on a real, clean checkout of the default branch when the tree started clean', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);

  runner.resetToMain();

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim();
  assert.equal(branch, 'main');
  const status = git(['status', '--porcelain'], repoDir);
  assert.equal(status.trim(), '');
});

// --- stacked file-decompose helpers (apply-task.js stacked branch path) ---------------

test('branchExists / checkoutBranch / checkoutTracking round-trip against a real repo', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);

  assert.equal(runner.branchExists('agent/decompose-x'), false);
  runner.createBranch('agent/decompose-x');
  fs.writeFileSync(path.join(repoDir, 'step1.txt'), 'move 1\n');
  git(['add', 'step1.txt'], repoDir);
  git(['commit', '-m', 'step 1'], repoDir);
  git(['push', '-u', 'origin', 'agent/decompose-x'], repoDir);
  runner.checkoutMain();

  assert.equal(runner.branchExists('agent/decompose-x'), true);
  assert.doesNotThrow(() => runner.checkoutBranch('agent/decompose-x'));
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), 'agent/decompose-x');
  assert.equal(fs.existsSync(path.join(repoDir, 'step1.txt')), true);

  // Local ref gone but origin still has it -> checkoutTracking rebuilds it from origin.
  runner.checkoutMain();
  git(['branch', '-D', 'agent/decompose-x'], repoDir);
  assert.equal(runner.branchExists('agent/decompose-x'), false);
  runner.fetchBranch('agent/decompose-x');
  assert.doesNotThrow(() => runner.checkoutTracking('agent/decompose-x'));
  assert.equal(fs.readFileSync(path.join(repoDir, 'step1.txt'), 'utf8'), 'move 1\n');
});

test('fetchBranch never throws for an unknown branch', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  assert.doesNotThrow(() => runner.fetchBranch('agent/decompose-does-not-exist'));
});

test('fetchBranch returns null and logs one [git-runner] line when the fetch fails', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  const realError = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  let got;
  try {
    got = runner.fetchBranch('agent/decompose-does-not-exist');
  } finally {
    console.error = realError;
  }
  assert.equal(got, null);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[git-runner\] fetchBranch\(agent\/decompose-does-not-exist\) failed:/);
});

test('fetchBranch returns the fetch output (not null) when the fetch succeeds', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  const got = runner.fetchBranch('main');
  assert.notEqual(got, null);
  assert.equal(typeof got, 'string');
});

// --- prepareStackedBranch (2026-09-08) --------------------------------------------------
// Grimmethy: "harden it properly with tests" -- root-caused live: the OLD apply-task.js
// logic trusted branchExists(name) (LOCAL-only) as proof a stacked branch was safe to
// check out, with no check that the local copy was actually current. A stale local
// branch -- same name, unrelated ancient content, origin's real copy long since merged
// and deleted -- made every apply attempt check out that stale tree and then fail to
// apply a diff computed against current main, identically, every retry. prepareStackedBranch
// replaces the old branchExists/checkoutBranch/checkoutTracking/try-catch dance with the
// same ahead/behind/diverged discipline resetToMain() already applies to mainBranch
// itself, now applied to a per-hub scratch branch too.

test('prepareStackedBranch: remote exists, no local ref -> syncs from origin', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/decompose-x');
  fs.writeFileSync(path.join(repoDir, 'step1.txt'), 'move 1\n');
  git(['add', 'step1.txt'], repoDir);
  git(['commit', '-m', 'step 1'], repoDir);
  git(['push', '-u', 'origin', 'agent/decompose-x'], repoDir);
  runner.checkoutMain();
  git(['branch', '-D', 'agent/decompose-x'], repoDir);

  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/decompose-x'));
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), 'agent/decompose-x');
  assert.equal(fs.readFileSync(path.join(repoDir, 'step1.txt'), 'utf8'), 'move 1\n');
});

test('prepareStackedBranch: remote exists, local is behind (⊆ origin) -> resets local to origin\'s tip', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/decompose-x');
  fs.writeFileSync(path.join(repoDir, 'step1.txt'), 'move 1\n');
  git(['add', 'step1.txt'], repoDir);
  git(['commit', '-m', 'step 1'], repoDir);
  git(['push', '-u', 'origin', 'agent/decompose-x'], repoDir);
  // A second host pushes step 2 to origin; THIS clone's local copy is now behind.
  const otherClone = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-other-clone-'));
  git(['clone', bareDir, otherClone]);
  git(['config', 'user.email', 'test@example.com'], otherClone);
  git(['config', 'user.name', 'Test'], otherClone);
  git(['fetch', 'origin', 'agent/decompose-x'], otherClone);
  git(['checkout', 'agent/decompose-x'], otherClone);
  fs.writeFileSync(path.join(otherClone, 'step2.txt'), 'move 2\n');
  git(['add', 'step2.txt'], otherClone);
  git(['commit', '-m', 'step 2'], otherClone);
  git(['push', 'origin', 'agent/decompose-x'], otherClone);

  runner.checkoutMain();
  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/decompose-x'));
  assert.equal(fs.existsSync(path.join(repoDir, 'step2.txt')), true, 'local must have synced forward to origin\'s tip');
});

test('prepareStackedBranch: remote exists, local is STRICTLY AHEAD (a prior push failed) -> trusts local, never discards the unpushed commit', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/decompose-x');
  fs.writeFileSync(path.join(repoDir, 'step1.txt'), 'move 1\n');
  git(['add', 'step1.txt'], repoDir);
  git(['commit', '-m', 'step 1'], repoDir);
  git(['push', '-u', 'origin', 'agent/decompose-x'], repoDir);
  // Step 2 commits locally, but its OWN push never happened (network blip, etc).
  fs.writeFileSync(path.join(repoDir, 'step2.txt'), 'move 2 -- never pushed\n');
  git(['add', 'step2.txt'], repoDir);
  git(['commit', '-m', 'step 2, unpushed'], repoDir);
  const localTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  runner.checkoutMain();

  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/decompose-x'));
  assert.equal(git(['rev-parse', 'agent/decompose-x'], repoDir).trim(), localTip, 'the unpushed commit must not be discarded');
  assert.equal(fs.existsSync(path.join(repoDir, 'step2.txt')), true);
});

test('prepareStackedBranch: remote exists but has diverged from local -> rescues local to a backup branch and resets to origin, discarding nothing', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/decompose-x');
  fs.writeFileSync(path.join(repoDir, 'step1.txt'), 'move 1\n');
  git(['add', 'step1.txt'], repoDir);
  git(['commit', '-m', 'step 1'], repoDir);
  git(['push', '-u', 'origin', 'agent/decompose-x'], repoDir);
  // Local commits its own step 2...
  fs.writeFileSync(path.join(repoDir, 'step2-local.txt'), 'local version\n');
  git(['add', 'step2-local.txt'], repoDir);
  git(['commit', '-m', 'local step 2'], repoDir);
  const localTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  // ...while a DIFFERENT step 2 landed on origin independently.
  const otherClone = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-other-clone-'));
  git(['clone', bareDir, otherClone]);
  git(['config', 'user.email', 'test@example.com'], otherClone);
  git(['config', 'user.name', 'Test'], otherClone);
  git(['fetch', 'origin', 'agent/decompose-x'], otherClone);
  git(['checkout', 'agent/decompose-x'], otherClone);
  fs.writeFileSync(path.join(otherClone, 'step2-other.txt'), 'other version\n');
  git(['add', 'step2-other.txt'], otherClone);
  git(['commit', '-m', 'a different step 2, pushed independently'], otherClone);
  git(['push', 'origin', 'agent/decompose-x'], otherClone);
  const otherTip = git(['rev-parse', 'agent/decompose-x'], otherClone).trim();
  runner.checkoutMain();

  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/decompose-x'));
  // The branch itself now matches origin's (the other side's) tip -- the pipeline can keep going.
  assert.equal(git(['rev-parse', 'agent/decompose-x'], repoDir).trim(), otherTip, 'agent/decompose-x resets to origin\'s tip');
  // Local's own unique commit was never dropped -- it lives on a rescue branch, both locally and pushed.
  const rescueBranches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent/decompose-x-rescued-*'], repoDir).trim().split('\n').filter(Boolean);
  assert.equal(rescueBranches.length, 1, 'exactly one rescue branch was created');
  assert.equal(git(['rev-parse', rescueBranches[0]], repoDir).trim(), localTip, 'the rescue branch points at local\'s original tip');
  const remoteRescue = git(['ls-remote', bareDir, `refs/heads/${rescueBranches[0]}`], repoDir).trim();
  assert.ok(remoteRescue.includes(localTip), 'the rescue branch was also pushed to origin');
});

// 2026-09-07 real incident + 2026-09-08 fix -- the two scenarios that matter when origin
// no longer has the branch at all (already merged + cleaned up, e.g. GitHub's own
// auto-delete-merged-branches).
test('prepareStackedBranch: no remote copy, local descends from CURRENT main -> trusts local as real unpushed work', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  // Branch off current main, commit, but NEVER push it anywhere.
  runner.createBranch('agent/decompose-x');
  fs.writeFileSync(path.join(repoDir, 'step1.txt'), 'move 1, never pushed\n');
  git(['add', 'step1.txt'], repoDir);
  git(['commit', '-m', 'step 1, never pushed'], repoDir);
  const localTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  runner.checkoutMain();

  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/decompose-x'));
  assert.equal(git(['rev-parse', 'agent/decompose-x'], repoDir).trim(), localTip, 'real never-pushed work must not be discarded');
});

test('prepareStackedBranch: no remote copy AND local is stale (does not descend from current main) -> discards it and starts fresh off main', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);

  // A stale local branch under the SAME name, from an ancient, unrelated point in
  // history -- exactly the incident: a 5-day-old leftover local branch, unrelated
  // content, origin's real copy long since merged and deleted.
  git(['branch', 'agent/decompose-x'], repoDir); // branches off the current (soon-to-be-stale) tip
  const staleTip = git(['rev-parse', 'agent/decompose-x'], repoDir).trim();

  // Main moves forward with real new commits AFTER the stale branch was created.
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2 -- main moved on\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'main moved on'], repoDir);
  git(['push', 'origin', 'main'], repoDir);
  const newMainTip = git(['rev-parse', 'main'], repoDir).trim();

  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/decompose-x'));
  const finalTip = git(['rev-parse', 'agent/decompose-x'], repoDir).trim();
  assert.notEqual(finalTip, staleTip, 'the stale local branch must be discarded, not trusted');
  assert.equal(finalTip, newMainTip, 'a fresh branch must be created off CURRENT main');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), 'agent/decompose-x');
});

test('prepareStackedBranch: no remote copy and no local branch at all -> creates fresh off main, no delete attempted', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  const mainTip = git(['rev-parse', 'main'], repoDir).trim();

  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/decompose-brand-new'));
  assert.equal(git(['rev-parse', 'agent/decompose-brand-new'], repoDir).trim(), mainTip);
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), 'agent/decompose-brand-new');
});

// --- remote copy exists but is itself STALE relative to main (2026-09-22) --------------
// Root-caused live: a rolling branch (TRIAGE_BRANCH) is never explicitly rebased on its
// own (apply-main-batch.js's own header says so) -- every branch of prepareStackedBranch's
// logic above only ever compares LOCAL to REMOTE, never asking whether the REMOTE copy
// itself has fallen behind current main. A human merged the branch (deleting it), but it
// got recreated anchored to a point of main from two days earlier and every apply cycle
// after that just kept stacking onto that same stale lineage -- silently reintroducing
// commits that had ALREADY separately landed on main (one of which was a finding a human
// had explicitly retracted as a false positive after the fact).

test('prepareStackedBranch: remote exists but is based on a stale point of main -> merges current main into it (the branch only advances)', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  git(['checkout', '-b', 'agent/triage-queue'], repoDir);
  commitFile(repoDir, 'candidate.md', 'entry A\n', 'append entry A');
  git(['push', '-u', 'origin', 'agent/triage-queue'], repoDir);

  // Main moves on independently (no overlap with the rolling branch's own change) --
  // exactly what happens every time a human merges something else into master while the
  // rolling branch sits untouched.
  git(['checkout', 'main'], repoDir);
  commitFile(repoDir, 'unrelated.txt', 'main moved on\n', 'unrelated main change');
  git(['push', 'origin', 'main'], repoDir);
  const newMainTip = git(['rev-parse', 'main'], repoDir).trim();

  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/triage-queue'));
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), 'agent/triage-queue');
  assert.doesNotThrow(
    () => execFileSync('git', ['merge-base', '--is-ancestor', newMainTip, 'agent/triage-queue'], { cwd: repoDir, stdio: 'pipe' }),
    'current main must now be an ancestor of the rebuilt branch',
  );
  assert.equal(fs.readFileSync(path.join(repoDir, 'candidate.md'), 'utf8'), 'entry A\n', 'the rolling branch\'s own real content survives the rebase');
  assert.equal(fs.readFileSync(path.join(repoDir, 'unrelated.txt'), 'utf8'), 'main moved on\n', 'current main\'s content is now included too');
});

test('prepareStackedBranch: remote exists, stale relative to main, AND main already carries an equivalent (re-authored) version of the same change -> the merge leaves no duplicate content', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  git(['checkout', '-b', 'agent/triage-queue'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'candidate.md'), 'base\nappend X\n');
  git(['add', 'candidate.md'], repoDir);
  git(['commit', '-m', 'append X'], repoDir);
  git(['push', '-u', 'origin', 'agent/triage-queue'], repoDir);

  // Main incorporates the SAME textual change independently (e.g. a human rebased and
  // merged a copy of this exact commit under a different sha) -- the exact shape of the
  // real incident this test is modeled on.
  git(['checkout', 'main'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'candidate.md'), 'base\nappend X\n');
  git(['add', 'candidate.md'], repoDir);
  git(['commit', '-m', 'append X (re-authored, different sha, already landed on main)'], repoDir);
  git(['push', 'origin', 'main'], repoDir);

  assert.doesNotThrow(() => runner.prepareStackedBranch('agent/triage-queue'));
  assert.equal(fs.readFileSync(path.join(repoDir, 'candidate.md'), 'utf8'), 'base\nappend X\n', 'no duplicate content -- the already-landed change is not reapplied a second time');
});

test('prepareStackedBranch: remote exists, stale relative to main, and merging main into it AND rebasing onto it both hit a REAL conflict -> throws for a human, aborts both, discards nothing', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  git(['checkout', '-b', 'agent/triage-queue'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2 -- from the rolling branch\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'rolling branch edits tracked.txt'], repoDir);
  git(['push', '-u', 'origin', 'agent/triage-queue'], repoDir);
  const branchTip = git(['rev-parse', 'agent/triage-queue'], repoDir).trim();

  // Main independently makes a GENUINELY CONFLICTING edit to the same line.
  git(['checkout', 'main'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2 -- from main, a real conflicting edit\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'main edits the same line differently'], repoDir);
  git(['push', 'origin', 'main'], repoDir);

  // Wording drift: the rebuild helper no longer says 'stale point of main'. It now surfaces the failing
  // step and conflicting paths (last changed by b17690401, "detect a rolling branch stale relative to main (#451)").
  // The 'discards nothing' guarantees below are unchanged.
  assert.throws(() => runner.prepareStackedBranch('agent/triage-queue'), /conflicting paths: tracked\.txt/);
  // Neither the merge nor the fallback rebase is left in progress (no MERGE_HEAD, no rebase-merge, no conflicted files), and the remote-tracking branch's own commit is untouched.
  assert.equal(fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD')), false, 'a failed merge must be aborted, not left in progress');
  assert.equal(fs.existsSync(path.join(repoDir, '.git', 'rebase-merge')), false, 'a failed fallback rebase must be aborted, not left in progress');
  assert.equal(git(['status', '--porcelain'], repoDir).trim(), '', 'no conflicted or modified files are left in the tree');
  assert.equal(git(['rev-parse', 'origin/agent/triage-queue'], repoDir).trim(), branchTip, 'the remote copy itself is never touched by a failed local merge');
});

test('remoteBranchExists reflects the real remote-tracking ref, independent of a same-named local branch', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  assert.equal(runner.remoteBranchExists('agent/decompose-x'), false);

  // A local-only branch exists, but origin never got it -- must still read false.
  git(['branch', 'agent/decompose-x'], repoDir);
  assert.equal(runner.remoteBranchExists('agent/decompose-x'), false);

  git(['checkout', 'agent/decompose-x'], repoDir);
  git(['push', '-u', 'origin', 'agent/decompose-x'], repoDir);
  assert.equal(runner.remoteBranchExists('agent/decompose-x'), true);
});

// --- early merge of a hub's shared branch (2026-09-20) ----------------------------------------------------------
// A hub is one stacked chain on one branch and is meant to land as ONE final merge, "with the flexibility to merge early". Merging the
// branch after piece 1 (the dashboard merges it into main and deletes the remote branch) must not strand or break pieces 2..N.
function commitFile(repoDir, file, content, msg) {
  fs.writeFileSync(path.join(repoDir, file), content);
  git(['add', file], repoDir);
  git(['commit', '-m', msg], repoDir);
}

test('a hub branch merged EARLY (remote deleted): the next piece starts a fresh branch off main that already carries the earlier pieces, and merges cleanly later', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  const B = 'agent/decompose-hub';

  // piece 1 (seq 1): the chain's first step creates the branch and pushes
  git(['checkout', '-b', B], repoDir);
  commitFile(repoDir, 'piece1.txt', 'one\n', 'piece 1');
  git(['push', '-u', 'origin', B], repoDir);

  // the human merges the branch EARLY: into main, remote branch deleted (the local copy lingers, as the pipeline's checkout keeps it)
  git(['checkout', 'main'], repoDir);
  git(['merge', '--no-ff', '-m', 'Merge hub branch early', B], repoDir);
  git(['push', 'origin', 'main'], repoDir);
  git(['push', 'origin', '--delete', B], repoDir);
  assert.equal(runner.remoteBranchExists(B), false, 'the remote copy is really gone');

  // piece 2 (seq 2) runs: prepareStackedBranch finds no remote copy and a local branch that no longer descends from main
  assert.doesNotThrow(() => runner.prepareStackedBranch(B));
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), B);
  assert.equal(fs.readFileSync(path.join(repoDir, 'piece1.txt'), 'utf8'), 'one\n', 'piece 1 is present: it came in through main');
  commitFile(repoDir, 'piece2.txt', 'two\n', 'piece 2');
  git(['push', '-u', 'origin', B], repoDir);

  // ...and the second, final merge brings ONLY piece 2 (piece 1 is already in main), with no conflict
  git(['checkout', 'main'], repoDir);
  git(['merge', '--no-ff', '-m', 'Merge hub branch final', B], repoDir);
  const files = git(['ls-files'], repoDir).split('\n').filter(Boolean).sort();
  assert.deepEqual(files, ['piece1.txt', 'piece2.txt', 'tracked.txt']);
  assert.deepEqual(git(['log', '--format=%s', '--no-merges'], repoDir).trim().split('\n').sort(), ['init', 'piece 1', 'piece 2'], 'each piece appears exactly once');
  assert.ok(bareDir);
});

test('a hub branch merged EARLY but the remote branch NOT deleted: the next piece continues on it, and the final merge adds only the new piece', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  const B = 'agent/decompose-hub';

  git(['checkout', '-b', B], repoDir);
  commitFile(repoDir, 'piece1.txt', 'one\n', 'piece 1');
  git(['push', '-u', 'origin', B], repoDir);
  git(['checkout', 'main'], repoDir);
  git(['merge', '--no-ff', '-m', 'Merge hub branch early', B], repoDir);
  git(['push', 'origin', 'main'], repoDir);

  assert.doesNotThrow(() => runner.prepareStackedBranch(B)); // remote exists, local ⊆ origin -> sync to origin's tip (piece 1)
  assert.equal(fs.readFileSync(path.join(repoDir, 'piece1.txt'), 'utf8'), 'one\n');
  commitFile(repoDir, 'piece2.txt', 'two\n', 'piece 2');
  git(['push', 'origin', B], repoDir);

  git(['checkout', 'main'], repoDir);
  git(['merge', '--no-ff', '-m', 'Merge hub branch final', B], repoDir);
  assert.deepEqual(git(['ls-files'], repoDir).split('\n').filter(Boolean).sort(), ['piece1.txt', 'piece2.txt', 'tracked.txt']);
});

// --- remoteHasUnmergedWork (2026-09-20) -------------------------------------------------
// apply-task.js's stacked seq 1 path recreates the branch off main; that is only safe when origin holds nothing on it that main lacks.

test('remoteHasUnmergedWork: false when origin has no such branch', () => {
  const { repoDir } = makeRepoWithOrigin();
  assert.equal(createRealGitRunner(repoDir).remoteHasUnmergedWork('agent/decompose-x'), false);
});

test('remoteHasUnmergedWork: true when origin carries pushed commits main lacks', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/decompose-x');
  fs.writeFileSync(path.join(repoDir, 'step1.txt'), 'move 1\n');
  git(['add', 'step1.txt'], repoDir);
  git(['commit', '-m', 'step 1'], repoDir);
  git(['push', '-u', 'origin', 'agent/decompose-x'], repoDir);
  runner.checkoutMain();
  git(['branch', '-D', 'agent/decompose-x'], repoDir);
  assert.equal(runner.remoteHasUnmergedWork('agent/decompose-x'), true);
});

test('remoteHasUnmergedWork: false once origin\'s branch is fully merged into main', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  git(['push', 'origin', 'HEAD:refs/heads/agent/decompose-merged'], repoDir); // same commit as main: nothing main lacks
  assert.equal(runner.remoteHasUnmergedWork('agent/decompose-merged'), false);
});

// 2026-09-23 (change_review backlog incident): in a DEDICATED apply clone (the one
// AGENT_MANAGER_APPLY_REPO_ROOT names) stray uncommitted content must never ride through resetToMain's
// stash/pop -- it re-dirtied the tree every cycle and aborted every checkout/rebase in the triage batch.
function withApplyRoot(root, fn) {
  const saved = process.env.AGENT_MANAGER_APPLY_REPO_ROOT;
  if (root === undefined) delete process.env.AGENT_MANAGER_APPLY_REPO_ROOT; else process.env.AGENT_MANAGER_APPLY_REPO_ROOT = root;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_APPLY_REPO_ROOT; else process.env.AGENT_MANAGER_APPLY_REPO_ROOT = saved;
  }
}

test('dedicated apply clone: resetToMain quarantines stray content to a patch under .git/ and does NOT pop it back', () => {
  const { repoDir } = makeRepoWithOrigin();
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\nSTRAY FIXTURE\n');
  fs.writeFileSync(path.join(repoDir, 'stray-untracked.txt'), 'untracked stray\n');
  withApplyRoot(repoDir, () => createRealGitRunner(repoDir).resetToMain());

  assert.equal(git(['status', '--porcelain'], repoDir).trim(), '', 'tree is clean after the reset -- nothing carried forward');
  assert.equal(git(['stash', 'list'], repoDir).trim(), '', 'no stash left behind');
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1\n');
  const qdir = path.join(repoDir, '.git', 'agent-manager-quarantine');
  const patches = fs.readdirSync(qdir);
  assert.equal(patches.length, 1, 'the stray content is preserved, recoverably');
  const body = fs.readFileSync(path.join(qdir, patches[0]), 'utf8');
  assert.match(body, /STRAY FIXTURE/);
  assert.match(body, /untracked stray/);
});

test('a NON-dedicated checkout keeps the old round-trip: resetToMain still pops the stash back', () => {
  const { repoDir } = makeRepoWithOrigin();
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\nlive WIP\n');
  withApplyRoot(undefined, () => createRealGitRunner(repoDir).resetToMain());
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1\nlive WIP\n');
  assert.equal(fs.existsSync(path.join(repoDir, '.git', 'agent-manager-quarantine')), false);
});

test('dedicated apply clone: a resetToMain with nothing dirty quarantines nothing', () => {
  const { repoDir } = makeRepoWithOrigin();
  withApplyRoot(repoDir, () => createRealGitRunner(repoDir).resetToMain());
  assert.equal(fs.existsSync(path.join(repoDir, '.git', 'agent-manager-quarantine')), false);
});

test('quarantineDirtyTree self-heals a dedicated apply clone (the batch pre-flight), and is a no-op anywhere else', () => {
  const { repoDir } = makeRepoWithOrigin();
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\nSTRAY\n');
  assert.equal(withApplyRoot(undefined, () => createRealGitRunner(repoDir).quarantineDirtyTree()), null);
  assert.match(git(['status', '--porcelain'], repoDir), /tracked\.txt/, 'not dedicated -> left alone');

  // Behaviour change by 16522e813 ("FF-2 Known generated files get a labelled commit instead of a block"):
  // quarantineDirtyTree no longer moves anything out of the tree and returns null even in a dedicated clone.
  // Dirt is now decided by assertCleanTree (commit generated docs, or stop apply), so the test asserts that.
  const patch = withApplyRoot(repoDir, () => createRealGitRunner(repoDir).quarantineDirtyTree());
  assert.equal(patch, null, 'no quarantine patch: nothing is moved out of the tree');
  assert.match(git(['status', '--porcelain'], repoDir), /tracked\.txt/, 'still dirty: assertCleanTree decides, not quarantine');
  assert.equal(git(['stash', 'list'], repoDir).trim(), '');
});

test('assertCleanTree passes on a clean tree and throws the stable DIRTY_CLONE_ERROR_PREFIX naming the files on a dirty one', () => {
  const { DIRTY_CLONE_ERROR_PREFIX } = require('./git-runner.js');
  const { repoDir } = makeRepoWithOrigin();
  const runner = withApplyRoot(undefined, () => createRealGitRunner(repoDir));
  assert.doesNotThrow(() => runner.assertCleanTree());
  fs.writeFileSync(path.join(repoDir, 'untracked-only.txt'), 'x');
  assert.doesNotThrow(() => runner.assertCleanTree(), 'untracked files never block checkout/rebase');
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\ndirty\n');
  assert.throws(() => runner.assertCleanTree(), (e) => e.message.startsWith(DIRTY_CLONE_ERROR_PREFIX) && /tracked\.txt/.test(e.message));
});

// --- retryPush: a plain second push of a kept local branch ---
test('retryPush: pushes a committed local branch to origin and returns true', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/kept-local');
  fs.writeFileSync(path.join(repoDir, 'kept.txt'), 'kept\n');
  git(['add', 'kept.txt'], repoDir);
  git(['commit', '-m', 'kept work'], repoDir);
  assert.equal(runner.retryPush('agent/kept-local'), true);
  const remoteTip = git(['ls-remote', bareDir, 'refs/heads/agent/kept-local'], repoDir).trim().split(/\s+/)[0];
  assert.equal(remoteTip, git(['rev-parse', 'agent/kept-local'], repoDir).trim());
});

test('retryPush: returns false (and throws nothing) when origin cannot be pushed to', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/kept-local-2');
  git(['remote', 'set-url', 'origin', path.join(repoDir, 'no-such-remote')], repoDir);
  assert.equal(runner.retryPush('agent/kept-local-2'), false);
});

// --- retryPushAfterRebase (2026-09-24) ---------------------------------------------------
// Reproduces the ordinary case behind the divergence incidents above one level earlier: a
// push rejected non-fast-forward because someone else pushed to the SAME branch first, on a
// change that doesn't actually conflict (a real triage-batch append only ever touches the
// end of a shared candidate doc). retryPushAfterRebase should recover from this without any
// human involvement.
test('retryPushAfterRebase: a non-conflicting push rejection recovers via fetch+rebase+push', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/triage-queue');
  git(['push', '-u', 'origin', 'agent/triage-queue'], repoDir);
  // Someone else pushes first...
  const otherClone = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-other-clone-'));
  git(['clone', bareDir, otherClone]);
  git(['config', 'user.email', 'test@example.com'], otherClone);
  git(['config', 'user.name', 'Test'], otherClone);
  git(['checkout', 'agent/triage-queue'], otherClone);
  fs.writeFileSync(path.join(otherClone, 'other-entry.txt'), 'someone else\'s batch\n');
  git(['add', 'other-entry.txt'], otherClone);
  git(['commit', '-m', 'their triage batch'], otherClone);
  git(['push', 'origin', 'agent/triage-queue'], otherClone);
  // ...then local commits its own, non-overlapping batch and its push is rejected.
  fs.writeFileSync(path.join(repoDir, 'my-entry.txt'), 'my batch\n');
  git(['add', 'my-entry.txt'], repoDir);
  git(['commit', '-m', 'my triage batch'], repoDir);
  const myTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  assert.throws(() => git(['push', 'origin', 'agent/triage-queue'], repoDir), /rejected|non-fast-forward/);

  assert.equal(runner.retryPushAfterRebase('agent/triage-queue'), true);
  assert.equal(git(['status', '--porcelain'], repoDir).trim(), '', 'rebase left a clean tree');
  // The helper returns an agent/ start to main, so the entries are checked on the branch itself, not the working tree.
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), 'main', 'returned to main after the push');
  assert.ok(git(['show', 'agent/triage-queue:other-entry.txt'], repoDir).includes('someone else'), 'their entry is present on the branch');
  assert.ok(git(['show', 'agent/triage-queue:my-entry.txt'], repoDir).includes('my batch'), 'my entry is present on the branch');
  const remoteTip = git(['ls-remote', bareDir, 'refs/heads/agent/triage-queue'], repoDir).trim().split(/\s+/)[0];
  assert.equal(remoteTip, git(['rev-parse', 'agent/triage-queue'], repoDir).trim(), 'the rebased commit actually landed on origin');
  assert.notEqual(remoteTip, myTip, 'the commit was rebased onto a new base, so its own SHA changed');
});

test('retryPushAfterRebase: a REAL conflict aborts cleanly and returns false, leaving local as it was', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/triage-queue');
  git(['push', '-u', 'origin', 'agent/triage-queue'], repoDir);
  const otherClone = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-other-clone-'));
  git(['clone', bareDir, otherClone]);
  git(['config', 'user.email', 'test@example.com'], otherClone);
  git(['config', 'user.name', 'Test'], otherClone);
  git(['checkout', 'agent/triage-queue'], otherClone);
  fs.writeFileSync(path.join(otherClone, 'tracked.txt'), 'v1\ntheir conflicting line\n');
  git(['add', 'tracked.txt'], otherClone);
  git(['commit', '-m', 'their conflicting edit'], otherClone);
  git(['push', 'origin', 'agent/triage-queue'], otherClone);
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\nmy conflicting line\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'my conflicting edit'], repoDir);
  const myTip = git(['rev-parse', 'HEAD'], repoDir).trim();
  assert.throws(() => git(['push', 'origin', 'agent/triage-queue'], repoDir), /rejected|non-fast-forward/);

  assert.equal(runner.retryPushAfterRebase('agent/triage-queue'), false);
  assert.equal(git(['status', '--porcelain'], repoDir).trim(), '', 'the aborted rebase leaves a clean tree');
  assert.equal(git(['rev-parse', 'agent/triage-queue'], repoDir).trim(), myTip, 'local is untouched -- the failed rebase changed nothing');
});

test('prepareStackedBranch: branch deleted on origin but stale local tracking ref remains -> not resurrected', () => {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/triage-x');
  fs.writeFileSync(path.join(repoDir, 'discarded.txt'), 'rejected candidate\n');
  git(['add', 'discarded.txt'], repoDir);
  git(['commit', '-m', 'Triage batch'], repoDir);
  git(['push', '-u', 'origin', 'agent/triage-x'], repoDir);
  runner.checkoutMain();
  git(['branch', '-D', 'agent/triage-x'], repoDir);
  // A human discards the branch on the remote; this clone is never `fetch --prune`d, so its
  // refs/remotes/origin/agent/triage-x survives (the live 2026-09-25 resurrection trigger).
  git(['branch', '-D', 'agent/triage-x'], bareDir);
  assert.ok(git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/agent/triage-x'], repoDir).trim());

  runner.prepareStackedBranch('agent/triage-x');

  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), 'agent/triage-x');
  assert.equal(fs.existsSync(path.join(repoDir, 'discarded.txt')), false, 'discarded commits must not come back');
  assert.throws(() => git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/agent/triage-x'], repoDir));
});

test('prepareStackedBranch: fetch failing for a NON-missing-ref reason leaves the tracking ref alone', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/triage-y');
  fs.writeFileSync(path.join(repoDir, 'keep.txt'), 'real\n');
  git(['add', 'keep.txt'], repoDir);
  git(['commit', '-m', 'Triage batch'], repoDir);
  git(['push', '-u', 'origin', 'agent/triage-y'], repoDir);
  runner.checkoutMain();
  git(['branch', '-D', 'agent/triage-y'], repoDir);
  // Point origin at an unreachable path: fetch and ls-remote both fail, neither says "gone".
  git(['remote', 'set-url', 'origin', path.join(os.tmpdir(), 'no-such-remote-dir-xyz')], repoDir);

  try { runner.prepareStackedBranch('agent/triage-y'); } catch { /* downstream steps may fail offline; only the ref matters */ }

  assert.ok(git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/agent/triage-y'], repoDir).trim());
});

test('annotateGitTimeout: a timed-out git call names the command and the cap, and keeps the original message', () => {
  const { annotateGitTimeout } = require('./git-runner.js');
  const err = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
  const out = annotateGitTimeout(err, ['push', '-u', 'origin', 'agent/triage-queue', '--verbose'], 60000);
  assert.equal(out, err, 'same error object, so e.status / e.code checks elsewhere still work');
  assert.match(err.message, /^git push -u origin agent\/triage-queue timed out after 60000ms \(ETIMEDOUT\): spawnSync git ETIMEDOUT$/);
  assert.equal(annotateGitTimeout(err, ['push'], 60000).message, err.message, 'annotating twice does not stack');
});

test('annotateGitTimeout: non-timeout errors are left untouched', () => {
  const { annotateGitTimeout } = require('./git-runner.js');
  const err = Object.assign(new Error('fatal: not a git repository'), { status: 128 });
  assert.equal(annotateGitTimeout(err, ['status'], 60000).message, 'fatal: not a git repository');
});

// --- prepareStackedBranch: no rescue branch for a diverged local that only duplicates origin's content (brain dump bd-1791187136669, 2026-10-05) -----------------------
// TaxHarvest made 12 `agent/triage-queue-rescued-*` branches in ~6 h, each a near-copy of the live rolling branch: the stale-main rebase gives the same commits new SHAs,
// so local and origin look two-sided divergent although local adds nothing origin lacks. Anything that might be unique work must still be rescued.
function rollingFixture() {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  fs.writeFileSync(path.join(repoDir, 'doc.md'), 'a\nb\nc\nd\n');
  git(['add', 'doc.md'], repoDir);
  git(['commit', '-m', 'doc base'], repoDir);
  git(['push', 'origin', 'main'], repoDir);
  const runner = createRealGitRunner(repoDir);
  runner.createBranch('agent/rolling');
  fs.writeFileSync(path.join(repoDir, 'seed.txt'), 'seed\n');
  git(['add', 'seed.txt'], repoDir);
  git(['commit', '-m', 'rolling seed'], repoDir);
  git(['push', '-u', 'origin', 'agent/rolling'], repoDir);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-other-clone-'));
  git(['clone', bareDir, other]);
  git(['config', 'user.email', 'test@example.com'], other);
  git(['config', 'user.name', 'Test'], other);
  git(['config', 'core.autocrlf', 'false'], other);
  git(['checkout', 'agent/rolling'], other);
  const localCommit = (edit, msg = 'local change') => { edit(repoDir); git(['add', '-A'], repoDir); git(['commit', '-m', msg], repoDir); };
  const otherPush = (edit, msg = 'origin change') => { edit(other); git(['add', '-A'], other); git(['commit', '-m', msg, '--date', '2020-01-01T00:00:00'], other); git(['push', 'origin', 'agent/rolling'], other); };
  const rescueBranches = () => git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent/rolling-rescued-*'], repoDir).trim().split('\n').filter(Boolean);
  const remoteRescues = () => git(['ls-remote', '--heads', bareDir, 'agent/rolling-rescued-*'], repoDir).trim().split('\n').filter(Boolean);
  const prepare = () => {
    runner.checkoutMain();
    const logged = [];
    const orig = console.error;
    console.error = (...a) => { logged.push(a.join(' ')); };
    try { runner.prepareStackedBranch('agent/rolling'); } finally { console.error = orig; }
    return logged;
  };
  return { bareDir, repoDir, other, runner, localCommit, otherPush, rescueBranches, remoteRescues, prepare };
}
const appendLines = (...lines) => (dir) => fs.appendFileSync(path.join(dir, 'doc.md'), lines.map((l) => `${l}\n`).join(''));
const writeDoc = (text) => (dir) => fs.writeFileSync(path.join(dir, 'doc.md'), text);

test('prepareStackedBranch: a diverged local that holds the SAME content as origin under a different SHA is reset without a rescue branch, and says so', () => {
  const f = rollingFixture();
  f.localCommit(appendLines('e', 'f'));
  f.otherPush(appendLines('e', 'f'));                                       // same added content, different commit (the stale-main rebase shape)
  git(['fetch', 'origin'], f.repoDir);
  const localTip = git(['rev-parse', 'agent/rolling'], f.repoDir).trim();
  assert.notEqual(localTip, git(['rev-parse', 'origin/agent/rolling'], f.repoDir).trim(), 'the two sides really are different commits');
  const logged = f.prepare();
  assert.deepEqual(f.rescueBranches(), [], 'no local rescue branch');
  assert.deepEqual(f.remoteRescues(), [], 'no pushed rescue branch');
  assert.equal(git(['rev-parse', 'agent/rolling'], f.repoDir).trim(), git(['rev-parse', 'origin/agent/rolling'], f.repoDir).trim(), 'local is reset to origin\'s tip');
  assert.ok(logged.some((l) => /adds nothing origin lacks \(a duplicate of origin's content\) -- resetting without a rescue branch/.test(l)), 'the skipped rescue is logged');
});

test('prepareStackedBranch: a patch-equivalent deletion-only copy (only the cherry signal holds) is reset without a rescue branch', () => {
  const f = rollingFixture();
  f.localCommit(writeDoc('a\nb\nc\n'));                                    // deletes line d
  f.otherPush(writeDoc('a\nb\nc\n'));                                      // the same deletion, different commit
  git(['fetch', 'origin'], f.repoDir);
  f.prepare();
  assert.deepEqual(f.rescueBranches(), []);
  assert.deepEqual(f.remoteRescues(), []);
});

test('prepareStackedBranch: a local that adds a SUBSET of the lines origin added (not patch-equivalent) is reset without a rescue branch', () => {
  const f = rollingFixture();
  f.localCommit(appendLines('e'));
  f.otherPush(appendLines('e', 'f'));
  git(['fetch', 'origin'], f.repoDir);
  f.prepare();
  assert.deepEqual(f.rescueBranches(), []);
  assert.deepEqual(f.remoteRescues(), []);
});

test('prepareStackedBranch: local content that is partly duplicate and partly unique is still rescued', () => {
  const f = rollingFixture();
  f.localCommit(appendLines('e', 'unique-local-line'));
  f.otherPush(appendLines('e', 'f'));
  git(['fetch', 'origin'], f.repoDir);
  const localTip = git(['rev-parse', 'agent/rolling'], f.repoDir).trim();
  f.prepare();
  assert.equal(f.rescueBranches().length, 1, 'exactly one rescue branch');
  assert.equal(git(['rev-parse', f.rescueBranches()[0]], f.repoDir).trim(), localTip, 'it preserves local\'s tip');
  assert.equal(f.remoteRescues().length, 1, 'and it was pushed');
});

test('prepareStackedBranch: a local commit that only DELETES lines origin lacks the deletion of is still rescued', () => {
  const f = rollingFixture();
  f.localCommit(writeDoc('a\nb\nc\n'));                                    // deletes d (origin keeps it)
  f.otherPush(appendLines('e'));
  git(['fetch', 'origin'], f.repoDir);
  f.prepare();
  assert.equal(f.rescueBranches().length, 1, 'a deletions-only change is never treated as a duplicate');
});

test('prepareStackedBranch: histories with no common ancestor cannot be compared and are still rescued', () => {
  const f = rollingFixture();
  git(['checkout', '--orphan', 'unrelated-tmp'], f.repoDir);
  git(['rm', '-rf', '.'], f.repoDir);
  fs.writeFileSync(path.join(f.repoDir, 'orphan.txt'), 'orphan content\n');   // content origin does not have, and no shared history to compare from
  git(['add', '-A'], f.repoDir);
  git(['commit', '-m', 'unrelated root'], f.repoDir);
  git(['branch', '-f', 'agent/rolling', 'unrelated-tmp'], f.repoDir);
  git(['checkout', 'main'], f.repoDir);
  git(['branch', '-D', 'unrelated-tmp'], f.repoDir);
  git(['fetch', 'origin'], f.repoDir);
  f.prepare();
  assert.equal(f.rescueBranches().length, 1, 'no merge-base: any doubt falls through to the old rescue');
});

test('prepareStackedBranch: a local merge commit with its own edit is still rescued even though git cherry cannot see merge commits', () => {
  const f = rollingFixture();
  git(['checkout', '-b', 'side', 'agent/rolling'], f.repoDir);
  fs.appendFileSync(path.join(f.repoDir, 'doc.md'), 'side\n');
  git(['add', '-A'], f.repoDir);
  git(['commit', '-m', 'side commit'], f.repoDir);
  git(['checkout', 'agent/rolling'], f.repoDir);
  git(['merge', '--no-ff', '--no-commit', 'side'], f.repoDir);
  fs.appendFileSync(path.join(f.repoDir, 'doc.md'), 'merge-only-edit\n');   // an edit that exists only in the merge commit
  git(['add', '-A'], f.repoDir);
  git(['commit', '-m', 'merge side with an extra edit'], f.repoDir);
  // origin gets a patch-equivalent copy of the side commit (different SHA), so cherry sees nothing unique among the non-merge commits
  f.otherPush(appendLines('side'), 'same change as the side commit');
  git(['fetch', 'origin'], f.repoDir);
  f.prepare();
  assert.equal(f.rescueBranches().length, 1, 'the merge-only edit is unique work: rescued');
});

// --- the rewrite loop (brain dump bd-1791228522460, 2026-10-05) ---------------------------------------------------------------------------------------------
// The old stale-main REBASE rewrote only the local branch: origin never contained main, the block re-fired every tick, a batch tick had its plain push rejected and
// retryPushAfterRebase rebased back onto the old origin tip, and a tick with nothing to commit left the rewrite unpushed so the next tick saw two-sided divergence
// (a `-rescued-` branch each time). A merge only advances the branch.
function loopFixture() {
  const { bareDir, repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  const NAME = 'agent/triage-queue';
  git(['checkout', '-b', NAME], repoDir);
  commitFile(repoDir, 'candidate.md', 'entry A\n', 'append entry A');
  git(['push', '-u', 'origin', NAME], repoDir);
  git(['checkout', 'main'], repoDir);
  const moveMain = (file, text) => { git(['checkout', 'main'], repoDir); commitFile(repoDir, file, text, `main moves: ${file}`); git(['push', 'origin', 'main'], repoDir); };
  const sh = (args) => git(args, repoDir).trim();
  const ancestor = (a, b) => { try { execFileSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: repoDir, stdio: 'pipe' }); return true; } catch { return false; } };
  const rescues = () => ({
    local: git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent/triage-queue-rescued-*'], repoDir).trim().split('\n').filter(Boolean),
    remote: git(['ls-remote', '--heads', bareDir, 'agent/triage-queue-rescued-*'], repoDir).trim().split('\n').filter(Boolean),
  });
  // one apply tick, shaped like lib/apply-main-batch.js: prepare, (maybe) commit + push, push rejection -> retryPushAfterRebase, then back to main
  const tick = ({ batch }) => {
    const before = sh(['rev-parse', `refs/heads/${NAME}`]);
    runner.prepareStackedBranch(NAME);
    if (batch) {
      fs.appendFileSync(path.join(repoDir, 'candidate.md'), `${batch}\n`);
      git(['add', 'candidate.md'], repoDir);
      git(['commit', '-m', 'Triage batch: 1 candidate-doc update(s)'], repoDir);
      try { runner.push(NAME); } catch { runner.retryPushAfterRebase(NAME); }
    }
    runner.checkoutMain();
    git(['fetch', 'origin'], repoDir);
    return { before, after: sh(['rev-parse', `refs/heads/${NAME}`]), origin: sh(['rev-parse', `origin/${NAME}`]) };
  };
  return { repoDir, runner, NAME, moveMain, sh, ancestor, rescues, tick };
}

test('prepareStackedBranch: after the merge a second call is a no-op, and local is strictly ahead of origin by the merge', () => {
  const f = loopFixture();
  f.moveMain('unrelated.txt', 'main moved on\n');
  git(['fetch', 'origin'], f.repoDir);
  f.runner.prepareStackedBranch(f.NAME);
  const afterFirst = f.sh(['rev-parse', `refs/heads/${f.NAME}`]);
  assert.ok(f.ancestor('origin/main', afterFirst), 'main is merged in');
  assert.ok(f.ancestor(`origin/${f.NAME}`, afterFirst), 'origin\'s tip is an ancestor of local (the merge only advanced the branch)');
  assert.notEqual(afterFirst, f.sh(['rev-parse', `origin/${f.NAME}`]), 'local is ahead of origin');
  assert.equal(f.sh(['rev-list', '--count', `origin/${f.NAME}..${afterFirst}`]) >= '1', true);
  f.runner.checkoutMain();
  f.runner.prepareStackedBranch(f.NAME);                                     // second call: the 'trust local, strictly ahead' path
  assert.equal(f.sh(['rev-parse', `refs/heads/${f.NAME}`]), afterFirst, 'a second prepare changes nothing');
  assert.deepEqual(f.rescues(), { local: [], remote: [] });
});

test('apply ticks against a rolling branch whose remote lacks main: no tip is ever rewritten, origin contains main after the first tick, no rescue branch appears (batch / nothing / main moves / batch / nothing)', () => {
  const f = loopFixture();
  f.moveMain('unrelated.txt', 'main moved on\n');
  const t1 = f.tick({ batch: 'entry B' });                                    // batch tick: merge, commit, push (fast-forward)
  assert.ok(f.ancestor('origin/main', `origin/${f.NAME}`), 'after tick 1 origin contains main');
  assert.equal(t1.after, t1.origin, 'tick 1: local and origin agree after the push');
  const t2 = f.tick({ batch: null });                                         // nothing to commit: nothing rewritten, nothing diverges
  assert.equal(t2.after, t1.after, 'tick 2 changed nothing');
  f.moveMain('unrelated2.txt', 'main moves again\n');
  const t3 = f.tick({ batch: 'entry C' });                                    // main moved again: merged once more, then the batch is pushed ff
  assert.ok(f.ancestor('origin/main', `origin/${f.NAME}`), 'after tick 3 origin contains the new main too');
  assert.ok(f.ancestor(t1.after, t3.after), 'tick 3\'s tip descends from tick 1\'s tip: no history was rewritten');
  assert.equal(t3.after, t3.origin, 'tick 3: local and origin agree after the push');
  const t4 = f.tick({ batch: null });
  assert.equal(t4.after, t3.after, 'tick 4 changed nothing');
  assert.deepEqual(f.rescues(), { local: [], remote: [] }, 'no rescue branch was ever created, locally or on the remote');
  assert.equal(f.sh(['rev-parse', '--abbrev-ref', 'HEAD']), 'main', 'the checkout is back on main after every tick');
  assert.equal(git(['show', `origin/${f.NAME}:candidate.md`], f.repoDir), 'entry A\nentry B\nentry C\n', 'both batches are on the branch, once each');
});

test('prepareStackedBranch: when the merge conflicts but the rebase would not (main carries the same change under another SHA plus an adjacent edit), it falls back to the rebase instead of throwing', () => {
  const { repoDir } = makeRepoWithOrigin();
  const runner = createRealGitRunner(repoDir);
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'l1\nl2\n');
  git(['add', 'f.txt'], repoDir); git(['commit', '-m', 'f base'], repoDir); git(['push', 'origin', 'main'], repoDir);
  git(['checkout', '-b', 'agent/triage-queue'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'l1\na1\nl2\n');
  git(['commit', '-am', 'rolling: insert a1'], repoDir);
  git(['push', '-u', 'origin', 'agent/triage-queue'], repoDir);
  git(['checkout', 'main'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'l1\na1\nl2\n');                      // main lands the SAME change under its own SHA ...
  git(['commit', '-am', 'main: insert a1 (same patch, other sha)'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'f.txt'), 'l1\na1\nb\n');                       // ... then edits the adjacent line, which makes a three-way merge conflict
  git(['commit', '-am', 'main: change l2'], repoDir);
  git(['push', 'origin', 'main'], repoDir);
  const newMain = git(['rev-parse', 'main'], repoDir).trim();
  const logged = [];
  const orig = console.error; console.error = (...a) => { logged.push(a.join(' ')); };
  try { runner.prepareStackedBranch('agent/triage-queue'); } finally { console.error = orig; }
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim(), 'agent/triage-queue');
  assert.doesNotThrow(() => execFileSync('git', ['merge-base', '--is-ancestor', newMain, 'agent/triage-queue'], { cwd: repoDir, stdio: 'pipe' }), 'current main is an ancestor after the fallback');
  assert.equal(fs.readFileSync(path.join(repoDir, 'f.txt'), 'utf8'), 'l1\na1\nb\n', 'the content is main\'s (the duplicate was dropped by the rebase)');
  assert.equal(fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD')), false, 'no merge left in progress');
  assert.ok(logged.some((l) => /conflicted; rebased onto main instead/.test(l)), 'the fallback is logged');
});


// A bare origin whose HEAD is master, plus a stray `main` with unrelated history: the default is master (origin/HEAD), not main.
function makeOriginWithStrayMain() {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-strayorigin-'));
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-strayseed-'));
  git(['init', '--bare', '-b', 'master', bareDir]);
  git(['init', '-b', 'master', seedDir]);
  git(['config', 'user.email', 'test@example.com'], seedDir);
  git(['config', 'user.name', 'Test'], seedDir);
  fs.writeFileSync(path.join(seedDir, 'a.txt'), 'a\n');
  git(['add', 'a.txt'], seedDir);
  git(['commit', '-m', 'real'], seedDir);
  git(['push', bareDir, 'master'], seedDir);
  git(['checkout', '--orphan', 'main'], seedDir);
  fs.writeFileSync(path.join(seedDir, 'b.txt'), 'b\n');
  git(['add', 'b.txt'], seedDir);
  git(['rm', '-q', '-f', 'a.txt'], seedDir);
  git(['commit', '-m', 'stray'], seedDir);
  git(['push', bareDir, 'main'], seedDir);
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runner-test-strayclone-'));
  git(['clone', bareDir, repoDir]);
  return { bareDir, repoDir };
}

test('detectDefaultBranch prefers origin/HEAD (master) over a stray unrelated main', () => {
  const { repoDir } = makeOriginWithStrayMain();
  assert.equal(detectDefaultBranch(repoDir), 'master');
});

test('detectDefaultBranch falls back to main-then-master when origin/HEAD is unset', () => {
  const { repoDir } = makeOriginWithStrayMain();
  git(['remote', 'set-head', 'origin', '-d'], repoDir);
  assert.equal(detectDefaultBranch(repoDir), 'main');
});

test('detectDefaultBranch: AGENT_MANAGER_MAIN_BRANCH still wins over origin/HEAD', () => {
  const { repoDir } = makeOriginWithStrayMain();
  const old = process.env.AGENT_MANAGER_MAIN_BRANCH;
  process.env.AGENT_MANAGER_MAIN_BRANCH = 'main';
  try { assert.equal(detectDefaultBranch(repoDir), 'main'); } finally { if (old === undefined) delete process.env.AGENT_MANAGER_MAIN_BRANCH; else process.env.AGENT_MANAGER_MAIN_BRANCH = old; }
});
