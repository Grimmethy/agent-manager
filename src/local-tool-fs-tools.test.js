'use strict';

// The apply lock around a lane's shell commands: a command in a lane's own linked worktree must not take it; a main checkout, an unclear
// root, a registered root (even a linked worktree) and an unreadable registry must. Uses a temporary HOME, lock path, repos and registry.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { writeRootIsWorktree } = require('./local-tool-fs-tools.js');

const MODULE = path.join(__dirname, 'local-tool-fs-tools.js');
const tmpDirs = [];
function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
process.on('exit', () => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
}

// { main, worktree }: a main checkout and a linked worktree of it.
function repoWithWorktree() {
  const base = tmp('fs-tools-repo-');
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktree = path.join(base, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'lane', worktree);
  return { main, worktree: fs.realpathSync(worktree) };
}

function fixture() {
  const home = tmp('fs-tools-home-');
  const lockPath = path.join(home, '.local', 'state', 'agent-manager', 'locks', 'apply-task.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  return { home, lockPath };
}

// Holds the lock from another process until killed.
async function holdLock(lockPath) {
  const child = spawn('bash', ['-c', `exec 9>"${lockPath}"; flock 9; echo held; read x`], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise((res, rej) => {
    child.stdout.once('data', () => res());
    child.once('exit', () => rej(new Error('lock holder exited early')));
  });
  return child;
}

const RUNNER = `
const cfg = JSON.parse(process.env.LANE_CFG);
const t = require(cfg.module);
const registeredRoots = cfg.registered === 'unreadable' ? () => { throw new Error('no registry'); } : cfg.registered;
const r = t.runBashTool([cfg.root], {
  command: cfg.command, lockPath: cfg.lockPath, registeredRoots,
  sandboxWrap: (bin, binArgs) => ({ available: true, command: bin, args: binArgs }),
});
process.stdout.write(JSON.stringify(r) + '\\n');
`;

// runBashTool in its own process (it blocks synchronously). HOME is the temp one so the production default lock path is the temp one too.
function startLane({ root, home, lockPath, registered = [], command = 'echo hi' }) {
  const child = spawn(process.execPath, ['-e', RUNNER], {
    env: { ...process.env, HOME: home, LANE_CFG: JSON.stringify({ module: MODULE, root, lockPath, registered, command }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((res) => child.on('exit', () => {
    let result = null;
    try { result = JSON.parse(out.trim().split('\n').pop()); } catch { /* reported below */ }
    res({ result, err });
  }));
  return { child, done };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function assertWaits(opts) {
  const holder = await holdLock(opts.lockPath);
  const lane = startLane(opts);
  let finished = false;
  lane.done.then(() => { finished = true; });
  await sleep(800);
  assert.equal(finished, false, 'the command must wait while another process holds the lock');
  holder.kill('SIGKILL');
  const { result, err } = await lane.done;
  assert.ok(result, `no result: ${err}`);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /hi/);
}

test('a command in a linked worktree finishes while another process holds the lock', async () => {
  const { home, lockPath } = fixture();
  const { worktree } = repoWithWorktree();
  const holder = await holdLock(lockPath);
  try {
    const { result, err } = await startLane({ root: worktree, home, lockPath }).done;
    assert.ok(result, `no result: ${err}`);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /hi/);
  } finally {
    holder.kill('SIGKILL');
  }
});

test('a command in a main checkout waits until the lock is released', async () => {
  const { home, lockPath } = fixture();
  const { main } = repoWithWorktree();
  await assertWaits({ root: main, home, lockPath });
});

test('a command in a root with no .git (unclear) waits', async () => {
  const { home, lockPath } = fixture();
  await assertWaits({ root: tmp('fs-tools-plain-'), home, lockPath });
});

test('a registered root that is itself a linked worktree waits', async () => {
  const { home, lockPath } = fixture();
  const { worktree } = repoWithWorktree();
  await assertWaits({ root: worktree, home, lockPath, registered: [worktree] });
});

test('an unreadable registered list waits', async () => {
  const { home, lockPath } = fixture();
  const { worktree } = repoWithWorktree();
  await assertWaits({ root: worktree, home, lockPath, registered: 'unreadable' });
});

test('while a long command runs in a worktree, another process can take the lock', async () => {
  const { home, lockPath } = fixture();
  const { worktree } = repoWithWorktree();
  const marker = path.join(tmp('fs-tools-marker-'), 'started');
  const lane = startLane({ root: worktree, home, lockPath, command: `touch "${marker}"; sleep 3; echo hi` });
  for (let i = 0; i < 100 && !fs.existsSync(marker); i += 1) await sleep(100);
  assert.ok(fs.existsSync(marker), 'the long command started');
  const taken = spawnSync('bash', ['-c', `exec 9>"${lockPath}"; flock -n 9 && echo GOT || echo BUSY`], { encoding: 'utf8' });
  assert.match(taken.stdout, /GOT/, 'the lock must be free while the worktree command runs');
  const { result } = await lane.done;
  assert.equal(result.exitCode, 0);
});

test('writeRootIsWorktree: each branch', () => {
  const { main, worktree } = repoWithWorktree();
  assert.equal(writeRootIsWorktree(worktree, []), true);
  assert.equal(writeRootIsWorktree(main, []), false, 'main checkout (.git is a directory)');
  assert.equal(writeRootIsWorktree(tmp('fs-tools-plain-'), []), false, 'no .git');
  assert.equal(writeRootIsWorktree(path.join(os.tmpdir(), 'fs-tools-missing-' + Date.now()), []), false, 'root missing');
  assert.equal(writeRootIsWorktree(worktree, [worktree]), false, 'registered linked worktree');
  assert.equal(writeRootIsWorktree(worktree, [main, worktree]), false);
  assert.equal(writeRootIsWorktree(worktree, [main]), true, 'a different registered root does not matter');
  assert.equal(writeRootIsWorktree(worktree, () => { throw new Error('x'); }), false, 'unreadable list');
  assert.equal(writeRootIsWorktree(worktree, () => 'nope'), false, 'malformed list');
  const alias = path.join(tmp('fs-tools-alias-'), 'link');
  fs.symlinkSync(worktree, alias);
  assert.equal(writeRootIsWorktree(worktree, [alias]), false, 'registered through a symlink alias: real paths compared');
  const odd = tmp('fs-tools-odd-');
  fs.writeFileSync(path.join(odd, '.git'), 'gitdir: /somewhere/else\n');
  assert.equal(writeRootIsWorktree(odd, []), false, '.git file not pointing into worktrees/');
  fs.writeFileSync(path.join(odd, '.git'), 'garbage');
  assert.equal(writeRootIsWorktree(odd, []), false, 'unparsable .git file');
});
