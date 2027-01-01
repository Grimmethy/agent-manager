'use strict';

// The apply lock around a lane's shell commands: a command in a lane's own linked worktree must not take it; a main checkout, an unclear
// root, a registered root (even a linked worktree) and an unreadable registry must. Uses a temporary HOME, lock path, repos and registry.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { writeRootIsWorktree, applyLockPath, withApplyLock, APPLY_LOCK_PATH, resetForTests, draftCommandStallMs, resolveInsideRepo, resolveInsideRoots, RISKY_GIT_COMMAND_RE } = require('./local-tool-fs-tools.js');

const MODULE = path.join(__dirname, 'local-tool-fs-tools.js');
const tmpDirs = [];
function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
process.on('exit', () => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// Any lock taken without its own lockPath (in this process or a child, which inherits the variable) goes to a temporary folder, never
// the machine's real merge lock. Restored when the file finishes.
const prevLockDir = process.env.AGENT_MANAGER_LOCK_DIR;
process.env.AGENT_MANAGER_LOCK_DIR = tmp('fs-tools-lockdir-');
process.on('exit', () => {
  if (prevLockDir === undefined) delete process.env.AGENT_MANAGER_LOCK_DIR;
  else process.env.AGENT_MANAGER_LOCK_DIR = prevLockDir;
});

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

test('a successful command that writes to stderr returns that text in stderr, exit code 0', async () => {
  const { home, lockPath } = fixture();
  const { result, err } = await startLane({ root: tmp('fs-tools-stderr-'), home, lockPath, command: 'echo warn 1>&2' }).done;
  assert.ok(result, `no result: ${err}`);
  assert.equal(result.exitCode, 0);
  assert.match(result.stderr, /warn/);
});

test('a successful command whose stderr is longer than 2000 characters returns at most 2000 of it', async () => {
  const { home, lockPath } = fixture();
  const { result, err } = await startLane({ root: tmp('fs-tools-stderr-long-'), home, lockPath, command: 'yes x | head -c 3000 1>&2' }).done;
  assert.ok(result, `no result: ${err}`);
  assert.equal(result.exitCode, 0);
  assert.ok(result.stderr.length > 0 && result.stderr.length <= 2000, `stderr length ${result.stderr && result.stderr.length}`);
});

test('applyLockPath: AGENT_MANAGER_LOCK_DIR set gives a file in that folder', () => {
  const dir = tmp('fs-tools-applylock-');
  assert.equal(applyLockPath({ AGENT_MANAGER_LOCK_DIR: dir }), path.join(dir, 'apply-task.lock'));
});

test('applyLockPath: unset or empty gives the default APPLY_LOCK_PATH', () => {
  assert.equal(applyLockPath({}), APPLY_LOCK_PATH);
  assert.equal(applyLockPath({ AGENT_MANAGER_LOCK_DIR: '' }), APPLY_LOCK_PATH);
  assert.equal(APPLY_LOCK_PATH, path.join(os.homedir(), '.local', 'state', 'agent-manager', 'locks', 'apply-task.lock'));
});

test('withApplyLock with no lockPath takes the lock in AGENT_MANAGER_LOCK_DIR, read at call time', () => {
  const prev = process.env.AGENT_MANAGER_LOCK_DIR;
  const dir = path.join(tmp('fs-tools-calltime-'), 'nested');
  process.env.AGENT_MANAGER_LOCK_DIR = dir;
  try {
    const lockFile = path.join(dir, 'apply-task.lock');
    const out = withApplyLock(() => {
      assert.equal(fs.existsSync(lockFile), true, 'the lock file is created in the folder from the variable');
      const r = spawnSync('bash', ['-c', `exec 9>"${lockFile}"; flock -n 9 && echo GOT || echo BUSY`], { encoding: 'utf8' });
      assert.match(r.stdout, /BUSY/, 'that file is the one really held');
      return 'ran';
    });
    assert.equal(out, 'ran');
  } finally {
    process.env.AGENT_MANAGER_LOCK_DIR = prev;
  }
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

test('writeRootIsWorktree: an unreadable registry returns false and logs exactly one line naming the registry path', () => {
  const { worktree } = repoWithWorktree();
  const regPath = path.join(tmp('fs-tools-reg-'), 'missing-projects.json');
  const prevReg = process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH;
  const prevErr = console.error;
  const lines = [];
  process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = regPath;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    resetForTests();
    assert.equal(writeRootIsWorktree(worktree), false, 'unreadable default registry takes the lock');
    assert.equal(writeRootIsWorktree(worktree), false);
  } finally {
    console.error = prevErr;
    if (prevReg === undefined) delete process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH;
    else process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = prevReg;
    resetForTests();
  }
  assert.equal(lines.length, 1, `expected one stderr line, got ${lines.length}`);
  assert.ok(lines[0].includes(regPath), 'the line names the registry path');
});

test('writeRootIsWorktree: a worktree I/O error propagates instead of returning false', () => {
  const { worktree } = repoWithWorktree();
  const origRead = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (String(p).endsWith('.git')) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
    return origRead(p, ...rest);
  };
  try {
    assert.throws(() => writeRootIsWorktree(worktree, []), /EIO: injected/);
  } finally {
    fs.readFileSync = origRead;
  }
});

// cargoRegistryBind: the helper that wraps findCargoRegistryPath with a read-only bind object. Only the registry folder is exposed; the parent
// .cargo folder (and any credentials.toml beside it) is never mounted.
const { cargoRegistryBind } = require('./local-tool-fs-tools.js');

test('cargoRegistryBind returns null when no .cargo/registry exists', () => {
  const emptyHome = tmp('fs-tools-crb-empty-');
  const result = cargoRegistryBind(emptyHome);
  assert.equal(result, null);
});

test('cargoRegistryBind returns null when .cargo/registry is a regular file', () => {
  const home = tmp('fs-tools-crb-file-');
  fs.mkdirSync(path.join(home, '.cargo'), { recursive: true });
  fs.writeFileSync(path.join(home, '.cargo', 'registry'), 'not a dir');
  const result = cargoRegistryBind(home);
  assert.equal(result, null);
  fs.rmSync(home, { recursive: true, force: true });
});

test('cargoRegistryBind returns null when .cargo/registry is unreadable', () => {
  const home = tmp('fs-tools-crb-unreadable-');
  const reg = path.join(home, '.cargo', 'registry');
  fs.mkdirSync(reg, { recursive: true });
  fs.chmodSync(reg, 0);
  const result = cargoRegistryBind(home);
  fs.chmodSync(reg, 0o755);
  assert.equal(result, null);
});

test('cargoRegistryBind returns { src, dest: /cargo/registry, readOnly: true } when registry exists', () => {
  const home = tmp('fs-tools-crb-good-');
  fs.mkdirSync(path.join(home, '.cargo', 'registry'), { recursive: true });
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const result = cargoRegistryBind();
    assert.ok(result, 'expected a bind object, got null');
    assert.equal(result.dest, '/cargo/registry');
    assert.equal(result.readOnly, true);
    assert.equal(result.src, path.join(home, '.cargo', 'registry'));
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('draftCommandStallMs: a positive integer is the window, anything else falls back to 30000', () => {
  assert.equal(draftCommandStallMs({ AGENT_MANAGER_DRAFT_COMMAND_STALL_MS: '45000' }), 45000);
  assert.equal(draftCommandStallMs({ AGENT_MANAGER_DRAFT_COMMAND_STALL_MS: '0' }), 30000);
  assert.equal(draftCommandStallMs({ AGENT_MANAGER_DRAFT_COMMAND_STALL_MS: '-5' }), 30000);
  assert.equal(draftCommandStallMs({ AGENT_MANAGER_DRAFT_COMMAND_STALL_MS: 'abc' }), 30000);
  assert.equal(draftCommandStallMs({}), 30000);
});

test('resolveInsideRepo: the root and paths under it are accepted; escapes and sibling names sharing the prefix are rejected', () => {
  const root = tmp('fs-tools-contain-');
  assert.equal(resolveInsideRepo(root, ''), root);
  assert.equal(resolveInsideRepo(root, 'a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.equal(resolveInsideRepo(root, '../x'), null, 'a .. escape');
  const sibling = `${root}-evil`;
  assert.equal(resolveInsideRepo(root, `../${path.basename(sibling)}/x`), null, 'a sibling directory sharing the name prefix');
});

test('resolveInsideRoots: a dangling link and a link leading outside the root are rejected; a real file inside is accepted', () => {
  const root = tmp('fs-tools-link-');
  fs.writeFileSync(path.join(root, 'real.txt'), 'x');
  assert.ok(resolveInsideRoots([root], 'real.txt'), 'a real file inside is accepted');
  fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, 'dangling'));
  assert.equal(resolveInsideRoots([root], 'dangling'), null, 'a dangling link');
  const outside = tmp('fs-tools-outside-');
  fs.symlinkSync(outside, path.join(root, 'out'));
  assert.equal(resolveInsideRoots([root], 'out/x.txt'), null, 'a link resolving outside every root');
});

test('RISKY_GIT_COMMAND_RE: matches git merge and git push, not other git subcommands', () => {
  for (const c of ['git merge main', 'git push origin HEAD', 'cd x && git push']) assert.ok(RISKY_GIT_COMMAND_RE.test(c), c);
  for (const c of ['git status', 'git mergetool', 'git log --oneline', 'digit merge']) assert.equal(RISKY_GIT_COMMAND_RE.test(c), false, c);
});

test('cargoRegistryBind is exported as a function', () => {
  assert.equal(typeof cargoRegistryBind, 'function');
});
