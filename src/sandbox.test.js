'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for sandbox.js -- bwrap-backed filesystem containment for adhoc-agentic-
// draft.js's real Bash-capable Claude CLI call. See that file's own header for the
// design rationale (single real backend, no vtable yet).
//
// Run: node --test src/sandbox.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { bwrapPath, wrapWithSandbox, buildBwrapArgs, clearBwrapPathCache, linkedWorktreeBinds, sandboxUserFiles } = require('./sandbox.js');

// Every buildBwrapArgs call in this file writes the sandbox user files into a temp folder,
// never into the real ~/.local/state/agent-manager/sandbox-user.
const sharedUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-user-'));
function buildArgs(opts) {
  return buildBwrapArgs({ userFilesDir: sharedUserDir, ...opts });
}

function withPath(pathValue, fn) {
  const prior = process.env.PATH;
  process.env.PATH = pathValue;
  clearBwrapPathCache();
  try {
    return fn();
  } finally {
    process.env.PATH = prior;
    clearBwrapPathCache();
  }
}

test('buildBwrapArgs binds read-only paths before writable paths, in the given order', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-'));
  const ro = path.join(dir, 'ro');
  const rw = path.join(dir, 'rw');
  fs.mkdirSync(ro);
  fs.mkdirSync(rw);

  const args = buildArgs({ workDir: rw, readOnlyBinds: [ro], writableBinds: [rw] });

  const roIndex = args.indexOf('--ro-bind');
  const rwIndex = args.indexOf('--bind');
  assert.ok(roIndex !== -1 && rwIndex !== -1, 'both bind flags must be present');
  assert.ok(roIndex < rwIndex, 'read-only binds must be applied before writable binds');
  assert.deepEqual(args.slice(roIndex, roIndex + 3), ['--ro-bind', ro, ro]);
  assert.deepEqual(args.slice(rwIndex, rwIndex + 3), ['--bind', rw, rw]);
});

test('buildBwrapArgs silently skips a bind path that does not exist on disk', () => {
  const missing = '/this/path/definitely/does/not/exist/on/this/host';
  const args = buildArgs({ workDir: os.tmpdir(), readOnlyBinds: [missing], writableBinds: [] });
  assert.equal(args.includes(missing), false);
  assert.equal(args.includes('--ro-bind'), true); // only the /etc/passwd bind remains
  assert.equal(args.includes('/etc/passwd'), true);
});

test('buildBwrapArgs mounts a linked-worktree .git: main .git as --ro-bind before worktree gitdir as --bind', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-worktree-'));
  const mainGit = path.join(base, 'main-repo', '.git');
  const worktreeGitdir = path.join(mainGit, 'worktrees', 'feature-branch');
  fs.mkdirSync(worktreeGitdir, { recursive: true });

  const workDir = path.join(base, 'worktree');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, '.git'), `gitdir: ${worktreeGitdir}\n`);
  fs.writeFileSync(path.join(worktreeGitdir, 'gitdir'), `${path.join(workDir, '.git')}\n`);   // git's back-pointer

  const args = buildArgs({ workDir });

  const roIdx = args.indexOf('--ro-bind');
  const bindIdx = args.indexOf('--bind');
  assert.ok(roIdx !== -1, 'must emit --ro-bind for the main .git');
  assert.ok(bindIdx !== -1, 'must emit --bind for the worktree gitdir');
  assert.ok(roIdx < bindIdx, 'main .git ro-bind must precede worktree gitdir bind');
  assert.deepEqual(args.slice(roIdx, roIdx + 3), ['--ro-bind', mainGit, mainGit]);
  assert.deepEqual(args.slice(bindIdx, bindIdx + 3), ['--bind', worktreeGitdir, worktreeGitdir]);
});

test('buildBwrapArgs skips the worktree gitdir --bind when the gitdir path does not exist', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-worktree-missing-'));
  const workDir = path.join(base, 'worktree');
  fs.mkdirSync(workDir, { recursive: true });
  const missingGitdir = path.join(base, 'nowhere', '.git', 'worktrees', 'ghost');
  fs.writeFileSync(path.join(workDir, '.git'), `gitdir: ${missingGitdir}\n`);

  const args = buildArgs({ workDir });
  assert.equal(args.includes(missingGitdir), false);
});

test('buildBwrapArgs clears the environment before setting explicit env entries -- no inherited secrets', () => {
  const args = buildArgs({ workDir: os.tmpdir(), env: { FOO: 'bar' } });
  const clearIndex = args.indexOf('--clearenv');
  const fooIndex = args.indexOf('FOO');
  assert.ok(clearIndex !== -1, '--clearenv must be present');
  assert.ok(clearIndex < fooIndex, '--clearenv must come before the explicit --setenv entries');
  assert.deepEqual(args.slice(fooIndex - 1, fooIndex + 1), ['--setenv', 'FOO']);
  assert.equal(args[fooIndex + 1], 'bar');
});

test('buildBwrapArgs puts --dev /dev before the first bind, exactly once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-dev-order-'));
  const ro = path.join(dir, 'ro');
  const rw = path.join(dir, 'rw');
  fs.mkdirSync(ro);
  fs.mkdirSync(rw);

  const args = buildArgs({ workDir: rw, readOnlyBinds: [ro], writableBinds: [rw] });

  const devIdx = args.indexOf('--dev');
  assert.notEqual(devIdx, -1, '--dev must be present');
  assert.equal(args[devIdx + 1], '/dev');
  assert.equal(args.indexOf('--dev', devIdx + 1), -1, '--dev must appear exactly once');
  assert.ok(devIdx < args.indexOf('--ro-bind'), '--dev must come before the first --ro-bind');
  assert.ok(devIdx < args.indexOf('--bind'), '--dev must come before the first --bind');
});

test('buildBwrapArgs omits an env entry whose value is null/undefined', () => {
  const args = buildArgs({ workDir: os.tmpdir(), env: { FOO: null, BAR: undefined, BAZ: 'x' } });
  assert.equal(args.includes('FOO'), false);
  assert.equal(args.includes('BAR'), false);
  assert.ok(args.includes('BAZ'));
});

test('linkedWorktreeBinds parses a linked-worktree .git file into the ro main .git + rw worktree gitdir split', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-worktree-test-'));
  const mainGit = path.join(root, 'main', '.git');
  const worktreeGitDir = path.join(mainGit, 'worktrees', 'feat-x');
  fs.mkdirSync(worktreeGitDir, { recursive: true });
  const workDir = path.join(root, 'wt');
  fs.mkdirSync(workDir);
  fs.writeFileSync(path.join(workDir, '.git'), `gitdir: ${worktreeGitDir}\n`);
  fs.writeFileSync(path.join(worktreeGitDir, 'gitdir'), `${path.join(workDir, '.git')}\n`);   // git's back-pointer

  const binds = linkedWorktreeBinds(workDir);
  assert.deepEqual(binds, { readOnlyBinds: [mainGit], writableBinds: [worktreeGitDir] });
});

test('linkedWorktreeBinds returns empty binds when .git is a directory or absent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-normals-'));
  const normal = path.join(root, 'normal-repo');
  fs.mkdirSync(path.join(normal, '.git'), { recursive: true });
  assert.deepEqual(linkedWorktreeBinds(normal), { readOnlyBinds: [], writableBinds: [] });
  assert.deepEqual(linkedWorktreeBinds(path.join(root, 'no-dotgit-here')), { readOnlyBinds: [], writableBinds: [] });
  const malformed = path.join(root, 'malformed');
  fs.mkdirSync(malformed);
  fs.writeFileSync(path.join(malformed, '.git'), 'not-a-gitdir-line\n');
  assert.deepEqual(linkedWorktreeBinds(malformed), { readOnlyBinds: [], writableBinds: [] });
});

test('buildBwrapArgs emits --ro-bind <main .git> before --bind <worktree gitdir> for a linked-worktree workDir, skipping any that are missing on the host', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-wt-args-'));
  const mainGit = path.join(root, 'main', '.git');
  const worktreeGitDir = path.join(mainGit, 'worktrees', 'feat-y');
  fs.mkdirSync(worktreeGitDir, { recursive: true });
  const workDir = path.join(root, 'wt');
  fs.mkdirSync(workDir);
  fs.writeFileSync(path.join(workDir, '.git'), `gitdir: ${worktreeGitDir}\n`);
  fs.writeFileSync(path.join(worktreeGitDir, 'gitdir'), `${path.join(workDir, '.git')}\n`);   // git's back-pointer

  const args = buildArgs({ workDir });
  const roIndex = args.indexOf('--ro-bind', 0);
  const rwIndex = args.indexOf('--bind');
  assert.ok(roIndex !== -1 && rwIndex !== -1, 'both bind flags must be present');
  assert.ok(roIndex < rwIndex, 'read-only main .git bind must be applied before the writable worktree gitdir bind');
  assert.deepEqual(args.slice(roIndex, roIndex + 3), ['--ro-bind', mainGit, mainGit]);
  assert.deepEqual(args.slice(rwIndex, rwIndex + 3), ['--bind', worktreeGitDir, worktreeGitDir]);

  // A .git file pointing at a worktree gitdir that does not exist on the host must be
  // skipped entirely (same "missing optional path" treatment as every other bind).
  const missingDir = path.join(root, 'definitely-missing');
  const workDir2 = path.join(root, 'wt-missing');
  fs.mkdirSync(workDir2);
  fs.writeFileSync(path.join(workDir2, '.git'), `gitdir: ${missingDir}/worktrees/ghost\n`);
  const args2 = buildArgs({ workDir: workDir2 });
  assert.equal(args2.includes('--bind'), false);
  assert.equal(args2.includes(path.join(missingDir, 'worktrees', 'ghost')), false);
});

test('wrapWithSandbox reports available:false when bwrap is not on PATH', () => {
  withPath('/nonexistent-bin-dir-for-testing', () => {
    const result = wrapWithSandbox('echo', ['hi'], { workDir: os.tmpdir(), userFilesDir: sharedUserDir });
    assert.deepEqual(result, { available: false });
  });
});

test('bwrapPath finds bwrap by scanning PATH folders, with no which command on PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-scan-'));
  const fakeBwrap = path.join(dir, 'bwrap');
  fs.writeFileSync(fakeBwrap, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(fakeBwrap, 0o755);
  withPath(dir, () => {
    assert.equal(bwrapPath(), fakeBwrap);
    const result = wrapWithSandbox('echo', ['hi'], { workDir: os.tmpdir(), userFilesDir: sharedUserDir });
    assert.equal(result.available, true);
    assert.equal(result.command, fakeBwrap);
  });
});

test('bwrapPath is null and available is false when PATH has no executable bwrap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-nobwrap-'));
  withPath(dir, () => {
    assert.equal(bwrapPath(), null);
    assert.deepEqual(wrapWithSandbox('echo', ['hi'], { workDir: os.tmpdir(), userFilesDir: sharedUserDir }), { available: false });
  });
});

test('bwrapPath passes over a non-executable bwrap and picks a later executable one', () => {
  const first = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-noexec-'));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-exec-'));
  fs.writeFileSync(path.join(first, 'bwrap'), '#!/bin/sh\n');
  fs.chmodSync(path.join(first, 'bwrap'), 0o644);
  const good = path.join(second, 'bwrap');
  fs.writeFileSync(good, '#!/bin/sh\n');
  fs.chmodSync(good, 0o755);
  withPath([first, second].join(path.delimiter), () => {
    assert.equal(bwrapPath(), good);
  });
});

test('buildBwrapArgs adds the /etc passwd and group binds after every read-only and writable bind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-etc-order-'));
  const ro = path.join(dir, 'ro');
  const rw = path.join(dir, 'rw');
  const userDir = path.join(dir, 'user');
  fs.mkdirSync(ro);
  fs.mkdirSync(rw);

  const args = buildBwrapArgs({ workDir: rw, readOnlyBinds: [ro], writableBinds: [rw], userFilesDir: userDir });

  const passwdIdx = args.indexOf('/etc/passwd');
  const groupIdx = args.indexOf('/etc/group');
  assert.ok(passwdIdx !== -1 && groupIdx !== -1, 'both /etc binds must be present');
  assert.deepEqual(args.slice(passwdIdx - 2, passwdIdx + 1), ['--ro-bind', path.join(userDir, 'passwd'), '/etc/passwd']);
  assert.deepEqual(args.slice(groupIdx - 2, groupIdx + 1), ['--ro-bind', path.join(userDir, 'group'), '/etc/group']);
  assert.ok(args.lastIndexOf('--bind') < passwdIdx, 'the writable bind must come before the /etc binds');
  assert.ok(args.indexOf(ro) < passwdIdx, 'the read-only bind must come before the /etc binds');
});

test('sandboxUserFiles writes one line to passwd and one to group, with this process uid and gid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-files-'));
  const files = sandboxUserFiles(dir);
  const uid = process.getuid();
  const gid = process.getgid();
  assert.equal(fs.readFileSync(files.passwd, 'utf8'), `sandbox:x:${uid}:${gid}:sandbox:/tmp/sandbox-home:/bin/sh\n`);
  assert.equal(fs.readFileSync(files.group, 'utf8'), `sandbox:x:${gid}:\n`);
});

test('sandboxUserFiles does not rewrite a file whose content is already correct', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-norewrite-'));
  const files = sandboxUserFiles(dir);
  const before = fs.statSync(files.passwd);
  sandboxUserFiles(dir);
  const after = fs.statSync(files.passwd);
  assert.equal(after.ino, before.ino, 'an unchanged file must not be replaced');
  assert.equal(after.mtimeMs, before.mtimeMs, 'an unchanged file must not be rewritten');
});

test('buildBwrapArgs with a folder that cannot be written gives no /etc binds, does not throw, and writes one stderr line', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-unwritable-'));
  const blocker = path.join(base, 'a-regular-file');
  fs.writeFileSync(blocker, 'not a folder\n');
  const captured = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    captured.push(String(chunk));
    return true;
  };
  let args;
  try {
    args = buildBwrapArgs({ workDir: os.tmpdir(), userFilesDir: path.join(blocker, 'sub') });
  } finally {
    process.stderr.write = realWrite;
  }
  assert.equal(args.includes('/etc/passwd'), false);
  assert.equal(args.includes('/etc/group'), false);
  assert.equal(captured.length, 1, 'exactly one stderr write');
  assert.match(captured[0], /^sandbox: could not write the sandbox user files/);
  assert.ok(captured[0].endsWith('\n'), 'the stderr message is one line');
});

// The remaining tests need a real bwrap on this host -- skipped (not failed) elsewhere,
// same "environment-dependent, degrade gracefully" treatment other real-git/real-process
// tests in this codebase already use (see adhoc-agentic-draft.test.js's own real-git
// fixtures, which assume git is present the same unconditional way).
let hasBwrap = Boolean(bwrapPath());

test('wrapWithSandbox returns a real bwrap invocation that actually runs the wrapped command', { skip: !hasBwrap && 'bwrap not installed on this host' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-real-'));
  fs.writeFileSync(path.join(dir, 'visible.txt'), 'hello\n');

  const result = wrapWithSandbox('cat', [path.join(dir, 'visible.txt')], {
    workDir: dir,
    readOnlyBinds: ['/usr', '/bin', '/lib', '/lib64', dir],
    userFilesDir: sharedUserDir,
  });

  assert.equal(result.available, true);
  assert.match(result.command, /bwrap/);
  const output = execFileSync(result.command, result.args, { encoding: 'utf8' });
  assert.equal(output, 'hello\n');
});

test('wrapWithSandbox actually contains the filesystem -- a real, unbound file is genuinely unreachable', { skip: !hasBwrap && 'bwrap not installed on this host' }, () => {
  const boundDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-bound-'));
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-secret-'));
  fs.writeFileSync(path.join(secretDir, 'credentials.json'), '{"token":"real-secret-value"}\n');

  const result = wrapWithSandbox('cat', [path.join(secretDir, 'credentials.json')], {
    workDir: boundDir,
    readOnlyBinds: ['/usr', '/bin', '/lib', '/lib64', boundDir],
    userFilesDir: sharedUserDir,
  });

  assert.throws(() => execFileSync(result.command, result.args, { encoding: 'utf8', stdio: 'pipe' }));
});

test('inside a real sandbox, os.userInfo() answers with the sandbox home and /etc/passwd has one line', { skip: !hasBwrap && 'bwrap not installed on this host' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-userinfo-'));
  const nodePrefix = path.dirname(path.dirname(process.execPath));
  const code = `const os = require('os'); const fs = require('fs');
console.log(os.userInfo().homedir);
console.log(fs.readFileSync('/etc/passwd', 'utf8').split(String.fromCharCode(10)).filter(Boolean).length);`;

  const result = wrapWithSandbox(process.execPath, ['-e', code], {
    workDir: dir,
    readOnlyBinds: ['/usr', '/bin', '/lib', '/lib64', nodePrefix],
    writableBinds: [dir],
    userFilesDir: dir,
  });

  assert.equal(result.available, true);
  const output = execFileSync(result.command, result.args, { encoding: 'utf8' });
  assert.equal(output, '/tmp/sandbox-home\n1\n');
});

test('a .git file git did not register for this folder mounts nothing and is logged; a real worktree still mounts', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-registered-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, 'main');
  const workDir = path.join(base, 'wt');
  const git = (...args) => require('node:child_process').execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' });
  fs.mkdirSync(main);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('worktree', 'add', '-q', '--detach', workDir);
  const registered = path.join(main, '.git', 'worktrees', 'wt');
  assert.deepEqual(linkedWorktreeBinds(workDir), { readOnlyBinds: [path.join(main, '.git')], writableBinds: [registered] });

  const elsewhere = path.join(base, 'elsewhere', 'folder');
  fs.mkdirSync(elsewhere, { recursive: true });
  const said = [];
  const write = process.stderr.write;
  process.stderr.write = (s) => { said.push(String(s)); return true; };
  try {
    fs.writeFileSync(path.join(workDir, '.git'), `gitdir: ${elsewhere}\n`);
    assert.deepEqual(linkedWorktreeBinds(workDir), { readOnlyBinds: [], writableBinds: [] });
    const args = buildArgs({ workDir });
    assert.equal(args.includes(elsewhere) || args.includes(path.dirname(path.dirname(elsewhere))), false);
    // a registration the draft built inside its own folder, back-pointer and all
    const forged = path.join(workDir, 'a', 'worktrees', 'y');
    fs.mkdirSync(forged, { recursive: true });
    fs.writeFileSync(path.join(forged, 'gitdir'), `${path.join(workDir, '.git')}\n`);
    fs.writeFileSync(path.join(workDir, '.git'), `gitdir: ${forged}\n`);
    assert.deepEqual(linkedWorktreeBinds(workDir), { readOnlyBinds: [], writableBinds: [] });
    // the same from a command that runs in a sub-folder: the registration is outside that folder but still inside one it can write
    const sub = path.join(workDir, 'pkg');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${forged}\n`);
    fs.writeFileSync(path.join(forged, 'gitdir'), `${path.join(sub, '.git')}\n`);
    assert.equal(buildArgs({ workDir: sub, writableBinds: [workDir] }).includes(path.join(workDir, 'a')), false);
  } finally { process.stderr.write = write; }
  assert.match(said.join(''), /no git folder is mounted/);
});

test('a sandboxed command cannot change which git folder or config the host git will use for its worktree', (t) => {
  if (!bwrapPath()) return t.skip('bwrap not available');
  clearBwrapPathCache();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-locked-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, 'main');
  const workDir = path.join(base, 'wt');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(main, 'worktree', 'add', '-q', '--detach', workDir);
  const gitDir = path.join(main, '.git', 'worktrees', 'wt');
  const files = [path.join(workDir, '.git'), path.join(gitDir, 'commondir'), path.join(gitDir, 'gitdir')];
  const before = files.map((f) => fs.readFileSync(f, 'utf8'));
  // Not there when the sandbox is built: git reads it where extensions.worktreeConfig is on, so the command must not be able to create it.
  const ownConfig = path.join(gitDir, 'config.worktree');
  const script = files.map((f) => `(echo changed > '${f}') 2>/dev/null; rm -f '${f}' 2>/dev/null; mv '${f}' '${f}.old' 2>/dev/null`).join('; ')
    + `; (echo changed > '${ownConfig}') 2>/dev/null; echo new > made.txt; git status --porcelain`;
  const run = wrapWithSandbox('/bin/sh', ['-c', script], { workDir, readOnlyBinds: ['/usr', '/bin', '/lib', '/lib64'], writableBinds: [workDir] });
  const output = execFileSync(run.command, run.args, { encoding: 'utf8' });
  assert.deepEqual(files.map((f) => fs.readFileSync(f, 'utf8')), before);
  assert.equal(fs.readFileSync(ownConfig, 'utf8'), '');
  assert.match(output, /^\?\? made\.txt$/m);
});

test('a command that runs in a sub-folder cannot replace the .git file of the worktree it may write', (t) => {
  if (!bwrapPath()) return t.skip('bwrap not available');
  clearBwrapPathCache();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-sub-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, 'main');
  const workDir = path.join(base, 'wt');
  const git = (...args) => execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' });
  fs.mkdirSync(main);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('worktree', 'add', '-q', '--detach', workDir);
  fs.mkdirSync(path.join(workDir, 'pkg'));
  const dotGit = path.join(workDir, '.git');
  const before = fs.readFileSync(dotGit, 'utf8');
  const script = `(echo changed > '${dotGit}') 2>/dev/null; rm -f '${dotGit}' 2>/dev/null; echo ran`;
  const run = wrapWithSandbox('/bin/sh', ['-c', script], { workDir: path.join(workDir, 'pkg'), readOnlyBinds: ['/usr', '/bin', '/lib', '/lib64'], writableBinds: [workDir] });
  assert.equal(execFileSync(run.command, run.args, { encoding: 'utf8' }), 'ran\n');
  assert.equal(fs.readFileSync(dotGit, 'utf8'), before);
});
