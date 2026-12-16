'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Scratch folders only: every root, repo, ledger and file here is in a temp folder of this test. The CLI runs name their roots twice
// (AGENT_MANAGER_SHM_ROOT and AGENT_MANAGER_SCRATCH_ROOTS), so no single broken rule can point a run at a real folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { isTestLeftover, isProtectedName, sweepRoots, TEST_PREFIXES } = require('./scratch-rules');
const { pathsInUse, repoFolders, listedWorktrees, mountPoints, topNames, isLiveWorktree } = require('./scratch-guards');
const { shmSweep, removeEntry, DAY_MS } = require('./shm-scratch-sweep');

const CLI = path.join(__dirname, '..', 'scripts', 'shm-scratch-sweep.js');
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-rules-'));
  t.after(() => {
    spawnSync('chmod', ['-R', 'u+rwx', dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
};
const old = (p) => {
  const past = new Date(Date.now() - 2 * DAY_MS);
  fs.utimesSync(p, past, past);
  return p;
};
const mk = (root, name) => {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  return path.join(root, name);
};
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
const repoWithWorktree = (dir, worktree) => {
  const repo = mk(dir, 'repo');
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(repo, 'worktree', 'add', '-q', '--detach', worktree);
  return repo;
};

test('a known test leftover is a test prefix followed by a random ending', () => {
  for (const name of ['review-task-test-aPUagE', 'system-health-uRWpHJ', 'vtick-eGpy0U', 'some-new-test-ab3Cde', 'selftest-Ab12cd', 'gate-selftest-t-7kaAOf', 'abr-a1b2_c3d', 'supersede-j2-Ab12cd']) {
    assert.equal(isTestLeftover(name), true, name);
  }
  for (const name of ['my-notes-aPUagE', 'latest-Backup', 'review-task-test-', 'system-health-backups', 'plugin-server', 'queue-backup', 'tmpq7_ab2cd', 'aPUagE', 'org.chromium.Chromium.aB3dEf', 'fitness-ab3Cde', 'some-new-test-abcdefgh']) {
    assert.equal(isTestLeftover(name), false, name);
  }
  assert.ok(TEST_PREFIXES.size > 500);
});

test('Claude, system and keep-listed names are protected', () => {
  for (const name of ['claude', 'claude-1000', 'claude-client-ia-root-Ab12cd', '.claude', 'systemd-private-abc', 'snap-private-tmp', 'tmux-1000', 'ssh-XXXXabcd', 'dbus-1', '.X11-unix', '.ICE-unix', '.font-unix', '.Test-unix', 'agent-manager-queue-cache', 'agent-manager-fetch-stamps']) {
    assert.equal(isProtectedName(name), true, name);
  }
  assert.equal(isProtectedName('review-task-test-aPUagE'), false);
});

test('the roots of a run: /dev/shm takes any name, the two test folders only test leftovers', () => {
  const live = sweepRoots({}, '/r/github/agent-manager');
  assert.deepEqual(live.map((r) => r.root), ['/dev/shm', '/tmp', '/r/github/_work/tmp-tests']);
  assert.equal(live[0].match('anything'), true);
  assert.equal(live[1].match('anything'), false);
  assert.equal(live[2].match('vtick-eGpy0U'), true);
  assert.deepEqual(sweepRoots({ AGENT_MANAGER_SHM_ROOT: '/x' }, '/r/a').map((r) => r.root), ['/x']);
  assert.deepEqual(sweepRoots({ AGENT_MANAGER_SCRATCH_ROOTS: '' }, '/r/a').map((r) => r.root), ['/dev/shm']);
  assert.deepEqual(sweepRoots({ AGENT_MANAGER_SHM_ROOT: '/x', AGENT_MANAGER_SCRATCH_ROOTS: '/y:/z' }, '/r/a').map((r) => r.root), ['/x', '/y', '/z']);
});

test('only old, matching, unused entries are planned; the rest are counted with the reason', (t) => {
  const root = tempDir(t);
  for (const name of ['gone-test-Ab12cd', 'busy-test-Ab12cd', 'tree-test-Ab12cd', 'own-worktree-test-Ab12cd', 'mnt-test-Ab12cd', 'claude-1000', 'my-notes']) mk(root, name);
  fs.writeFileSync(path.join(root, 'own-worktree-test-Ab12cd', '.git'), `gitdir: ${mk(root, 'gitdir-kept')}\n`);
  for (const name of fs.readdirSync(root)) old(path.join(root, name));
  mk(root, 'new-test-Ab12cd');
  const plan = shmSweep({
    root,
    match: isTestLeftover,
    inUse: new Set([path.join(root, 'busy-test-Ab12cd', 'deep', 'file')]),
    worktrees: new Set([path.join(root, 'tree-test-Ab12cd', 'wt')]),
    mounts: new Set([path.join(root, 'mnt-test-Ab12cd'), '/']),
  });
  assert.deepEqual(plan.entries.map((e) => path.basename(e.path)), ['gone-test-Ab12cd']);
  assert.deepEqual(plan.kept, { unknown: 2, inUse: 1, worktree: 2, mount: 1, protected: 1 });
});

test('pathsInUse sees a folder a live process stands in, a file it holds open, and paths on its command line and environment', async (t) => {
  const root = tempDir(t);
  const [cwd, held, arg, env] = ['cwd', 'held', 'arg', 'env'].map((n) => mk(root, n));
  fs.writeFileSync(path.join(held, 'log'), '');
  const code = 'require("fs").openSync(process.env.HELD, "a"); console.log("ready"); setTimeout(() => {}, 20000);';
  const child = spawn(process.execPath, ['-e', code, '--', `--dir=${arg}/x`], { cwd, env: { PATH: process.env.PATH, HELD: path.join(held, 'log'), OTHER: `/a:${env}` }, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  const names = topNames(root, pathsInUse());
  assert.deepEqual(['arg', 'cwd', 'env', 'held'].filter((n) => !names.has(n)), []);
});

test('pathsInUse sees a bound unix socket and a mapped file', (t) => {
  const proc = tempDir(t);
  mk(proc, 'net');
  mk(proc, '42');
  mk(proc, 'self');
  fs.writeFileSync(path.join(proc, 'net', 'unix'), 'Num RefCount Protocol Flags Type St Inode Path\n0: 00000002 0 0 0 01 5 /scratch/sock-test-Ab12cd/s.sock\n');
  fs.writeFileSync(path.join(proc, '42', 'maps'), '7f00-7f01 r-xp 00000000 08:01 9 /scratch/map-test-Ab12cd/lib.so (deleted)\n7f02-7f03 r-xp 00000000 08:01 10 /scratch/file-test-Ab12cd (deleted)\n');
  assert.deepEqual([...topNames('/scratch', pathsInUse(proc))].sort(), ['file-test-Ab12cd', 'map-test-Ab12cd', 'sock-test-Ab12cd']);
});

test('worktrees listed by a repo are found, also repos beside a registered one; a missing list is fine, an unreadable one throws', (t) => {
  const dir = tempDir(t);
  const wt = path.join(dir, 'scratch', 'wt');
  const repo = repoWithWorktree(dir, wt);
  const projects = path.join(dir, 'projects.json');
  fs.writeFileSync(projects, JSON.stringify([{ repoRoot: path.join(dir, 'other'), applyRepoRoot: null }]));
  mk(dir, 'other');
  assert.deepEqual(repoFolders(projects), [repo]);
  // An extra folder is read itself; its neighbours are not looked at.
  const alone = mk(mk(dir, 'far'), 'alone');
  const neighbour = mk(path.dirname(alone), 'neighbour');
  for (const r of [alone, neighbour]) git(r, 'init', '-q');
  assert.deepEqual(repoFolders(projects, [alone]).sort(), [alone, repo].sort());
  assert.ok(listedWorktrees([repo]).has(fs.realpathSync(wt)));
  // The clone a project is applied from is read too, wherever it is.
  const clone = mk(mk(dir, 'elsewhere'), 'clone');
  git(clone, 'init', '-q');
  fs.writeFileSync(projects, JSON.stringify([{ repoRoot: path.join(dir, 'other'), applyRepoRoot: clone }]));
  assert.deepEqual(repoFolders(projects).sort(), [clone, repo]);
  // A folder whose ".git" names a gitdir that is gone is no live worktree.
  const orphan = mk(dir, 'orphan');
  fs.writeFileSync(path.join(orphan, '.git'), 'gitdir: /nowhere/at/all\n');
  assert.equal(isLiveWorktree(orphan), false);
  assert.equal(listedWorktrees([mk(dir, 'other')]).size, 0);
  assert.equal(isLiveWorktree(wt), true);
  assert.equal(isLiveWorktree(repo), false);
  fs.chmodSync(path.join(repo, '.git', 'worktrees'), 0o000);
  assert.throws(() => listedWorktrees([repo]), /EACCES/);
  fs.chmodSync(path.join(repo, '.git', 'worktrees'), 0o755);
});

test('mountPoints reads the mount table, with spaces', (t) => {
  const file = path.join(tempDir(t), 'mounts');
  fs.writeFileSync(file, 'a /mnt/a\\040b ext4 rw 0 0\nproc /proc proc rw 0 0\n');
  assert.deepEqual([...mountPoints(file)], ['/mnt/a b', '/proc']);
});

test('removeEntry removes a tree with closed folders and unreadable files, never follows a symlink, and refuses a path outside the root', (t) => {
  // The root sits one level down, so that even a broken refusal rule could only reach folders of this test.
  const base = tempDir(t);
  const root = mk(base, 'root');
  const outside = mk(base, 'outside');
  fs.writeFileSync(path.join(outside, 'keep'), 'x');
  const entry = mk(root, 'trust-check-test-Ab12cd');
  const ssh = mk(entry, '.ssh');
  fs.writeFileSync(path.join(ssh, 'id_ed25519'), 'k');
  fs.symlinkSync(outside, path.join(ssh, 'link'));
  fs.chmodSync(path.join(ssh, 'id_ed25519'), 0o000);
  fs.chmodSync(ssh, 0o000);
  removeEntry(root, entry);
  assert.equal(fs.existsSync(entry), false);
  assert.equal(fs.existsSync(path.join(outside, 'keep')), true);
  for (const bad of [outside, root, path.join(root, '..'), path.join(root, 'a', 'b'), path.join(root, '.')]) {
    assert.throws(() => removeEntry(root, bad), /refused/, bad);
  }
  assert.equal(fs.existsSync(path.join(outside, 'keep')), true);
});

test('one CLI run over scratch roots: stale leftovers go, everything in use or listed stays', async (t) => {
  const dir = tempDir(t);
  const [shm, tmp] = ['shm', 'tmp'].map((n) => mk(dir, n));
  old(mk(shm, 'whatever'));
  const stale = mk(tmp, 'stale-test-Ab12cd');
  fs.writeFileSync(path.join(mk(stale, 'closed'), 'f'), 'x');
  fs.chmodSync(path.join(stale, 'closed'), 0o000);
  old(stale);
  const busy = old(mk(tmp, 'busy-test-Ab12cd'));
  const listed = mk(tmp, 'listed-test-Ab12cd');
  const repo = repoWithWorktree(dir, path.join(listed, 'wt'));
  fs.rmSync(path.join(listed, 'wt', '.git'));
  old(listed);
  old(mk(tmp, 'someones-folder'));
  const child = spawn('sleep', ['20'], { cwd: busy, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => child.once('spawn', resolve));
  const projects = path.join(dir, 'projects.json');
  fs.writeFileSync(projects, JSON.stringify([{ repoRoot: repo }]));
  const ledger = path.join(dir, 'ledger.jsonl');
  const env = { PATH: process.env.PATH, HOME: dir, AGENT_MANAGER_SHM_ROOT: shm, AGENT_MANAGER_SCRATCH_ROOTS: `${tmp}:${path.join(dir, 'absent')}`, AGENT_MANAGER_SHM_LEDGER: ledger, AGENT_MANAGER_PROJECTS_PATH: projects };
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
  const lines = () => fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  assert.equal(run(['--dry-run']).status, 0);
  assert.deepEqual(lines()[0].roots[1].kept, { unknown: 1, inUse: 1, worktree: 1, mount: 0, protected: 0 });
  assert.deepEqual(lines()[0].roots.map((r) => [r.root, r.planned, r.removed]), [[shm, 1, 0], [tmp, 1, 0]]);
  assert.equal(fs.existsSync(stale), true);

  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(tmp).sort(), ['busy-test-Ab12cd', 'listed-test-Ab12cd', 'someones-folder']);
  assert.deepEqual(fs.readdirSync(shm), []);
  const line = lines()[1];
  assert.equal(line.removed, 2);
  assert.deepEqual(line.errors, []);
  assert.deepEqual(line.roots[1].kept, { unknown: 1, inUse: 1, worktree: 1, mount: 0, protected: 0 });

  // A worktree list that cannot be read: nothing is removed anywhere, and the run says so.
  old(mk(tmp, 'later-test-Ab12cd'));
  fs.chmodSync(path.join(repo, '.git', 'worktrees'), 0o000);
  const blocked = run([]);
  fs.chmodSync(path.join(repo, '.git', 'worktrees'), 0o755);
  assert.equal(blocked.status, 1);
  assert.equal(fs.existsSync(path.join(tmp, 'later-test-Ab12cd')), true);
  assert.equal(lines()[2].removed, 0);
  assert.equal(lines()[2].errorCount, 1);
  assert.match(lines()[2].errors[0], /worktree lists could not be read/);
});
