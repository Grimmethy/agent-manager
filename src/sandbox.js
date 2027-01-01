'use strict';

// Bubblewrap-backed filesystem sandbox for the one real Bash-capable, unattended tool-use
// call in this codebase (adhoc-agentic-draft.js's agentic Claude Code CLI invocation, see
// that file's own header). Grimmethy, 2026-08-24: "Sandbox abstraction... What are the
// tangible benefits we could gain for agent manager?" -> "Ok, let's build it now" --
// discussed alongside nullclaw's 4-backend Sandbox vtable (Landlock/Firejail/Bubblewrap/
// Docker), but this host only actually has bwrap installed (confirmed live: no firejail,
// no docker, and Landlock has no CLI wrapper or Node binding available here even though
// the kernel supports it) -- one real usable backend doesn't need a plugin registry yet,
// so this is a single function, not a vtable. Add a registry when a second backend is
// genuinely needed, not before (see model-provider.js's own header on model-strategies.js
// shipping unused abstraction the same way).
//
// Inside the sandbox, /etc/passwd and /etc/group are replaced by two one-line files for the
// running uid (home /tmp/sandbox-home), so user-database lookups such as os.userInfo() answer.
// The host's own /etc/passwd and /etc/group are never bound in.
//
// Scope: filesystem containment, plus an optional process limit and memory limit on each run (see wrapWithSandbox). Network stays open -- Claude's own subscription API
// calls need it to function at all, and domain-scoped egress filtering (allow
// api.anthropic.com, block everything else a Bash-invoked curl could reach) needs a real
// proxy, out of scope for this pass. Documented here, not silently dropped.
//
// Confirmed live before writing this: a real `claude -p` call runs successfully inside a
// minimal bwrap profile with NO access to ~/.claude at all (headless -p mode needs nothing
// from there beyond CLAUDE_CODE_OAUTH_TOKEN, passed via env); a prompt directly asking
// Claude to read the real ~/.claude/.credentials.json file correctly got "No such file or
// directory" inside the sandbox -- the containment actually holds, not just "the CLI runs
// under bwrap."

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

let cachedBwrapPath;

// Returns the first executable regular file named `name` in the folders of PATH, in order, or null.
// No process is started. Empty PATH segments are skipped (never the current directory). A folder that
// cannot be read, or a file that is not executable, is passed over.
function findExecutableOnPath(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (e) {
      // not there, or not executable: try the next folder
    }
  }
  return null;
}
// One-shot check, cached at first call -- mirrors git-runner.js's own detectDefaultBranch()
// style for a similarly cheap, rarely-changing environment fact. clearBwrapPathCache is
// test-only (sandbox.test.js), so a test can force a fresh PATH lookup against a
// deliberately bwrap-less PATH to exercise the available:false branch without depending
// on whether the real test-runner host happens to have bwrap installed.
function bwrapPath() {
  if (cachedBwrapPath !== undefined) return cachedBwrapPath;
  cachedBwrapPath = findExecutableOnPath('bwrap');
  return cachedBwrapPath;
}
function clearBwrapPathCache() {
  cachedBwrapPath = undefined;
}

// The two run limits, each from its own setting. Unset means no limit for that setting. A set value that is not valid is refused.
const TASKS_MAX_SETTING = 'AGENT_MANAGER_SANDBOX_TASKS_MAX';
const MEMORY_MAX_SETTING = 'AGENT_MANAGER_SANDBOX_MEMORY_MAX';

let cachedSystemdRunPath;

// The scope that holds the limits is a transient unit made by the user's service manager through systemd-run.
function systemdRunPath() {
  if (cachedSystemdRunPath !== undefined) return cachedSystemdRunPath;
  cachedSystemdRunPath = findExecutableOnPath('systemd-run');
  return cachedSystemdRunPath;
}
function clearSystemdRunPathCache() {
  cachedSystemdRunPath = undefined;
}

// Returns the value of one limit setting, or null when it is unset. Throws, naming the setting, when it is set to something not valid.
function readLimitSetting(name, pattern, description) {
  const value = process.env[name];
  if (value === undefined) return null;
  if (!pattern.test(value)) throw new Error(`sandbox: ${name} is set to ${JSON.stringify(value)}, which is not valid (use ${description})`);
  return value;
}

// If workDir is a linked git worktree (its .git is a FILE containing a "gitdir:" line,
// not a directory), returns the two binds git needs to actually work inside a sandbox:
// the main <repoRoot>/.git as read-only (objects/refs are shared with the main checkout
// and must not be mutated by a worktree-local status/diff), and the worktree's own
// .git/worktrees/<name> gitdir as writable (HEAD, index, and other worktree-local state
// live there and git status/diff must be able to refresh them). Returns empty bind lists
// for a normal repo (.git directory), a workDir with no .git at all, or a .git file that
// somehow lacks a "gitdir:" line (malformed -- nothing safe to derive from). buildBwrapArgs
// then skips any of these paths that does not exist on the host, as with all other binds.
// The git folder of the worktree at workDir, only when git itself registered it: <main>/.git/worktrees/<name> whose `gitdir` file points back
// to workDir/.git. The `.git` file sits in the draft's own writable worktree, so what it says is never trusted on its own. null otherwise.
function registeredWorktreeGitDir(workDir, writable = []) {
  try {
    const gitFile = path.join(workDir, '.git');
    if (!fs.lstatSync(gitFile).isFile()) return null;
    const line = fs.readFileSync(gitFile, 'utf8').split('\n').find((l) => l.startsWith('gitdir:'));
    if (!line) return null;
    const gitDir = fs.realpathSync(path.resolve(workDir, line.slice('gitdir:'.length).trim()));
    if (path.basename(path.dirname(gitDir)) !== 'worktrees') return null;
    // A registration inside a folder the command can write is one a draft could have written: git keeps a worktree's git folder outside the worktree.
    // The command's folder can be a sub-folder of the worktree, so every writable folder counts, not only that one.
    if ([workDir, ...writable.filter((p) => fs.existsSync(p))].some((root) => (gitDir + path.sep).startsWith(fs.realpathSync(root) + path.sep))) return null;
    const back = fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim();
    return fs.realpathSync(path.resolve(gitDir, back)) === fs.realpathSync(gitFile) ? gitDir : null;
  } catch { return null; }
}

function linkedWorktreeBinds(workDir, writable) {
  const worktreeGitDir = registeredWorktreeGitDir(workDir, writable);
  if (worktreeGitDir) return { readOnlyBinds: [path.dirname(path.dirname(worktreeGitDir))], writableBinds: [worktreeGitDir] };
  let entry = null;
  try { entry = fs.lstatSync(path.join(workDir, '.git')); } catch { entry = null; }
  if (entry && !entry.isDirectory()) process.stderr.write(`sandbox: ${path.join(workDir, '.git')} does not name a worktree git registered for this folder, so no git folder is mounted\n`);
  return { readOnlyBinds: [], writableBinds: [] };
}

// Writes the sandbox's own one-line /etc/passwd and /etc/group (for the running uid, home
// /tmp/sandbox-home) into dir, so user-database lookups such as os.userInfo() inside the
// sandbox answer instead of finding no entry. Writes a file only when it is missing or its
// content differs, via a temporary name in the same folder and a rename, so two lanes never
// read a half-written file. Returns the two host paths. Throws if the folder cannot be written.
function sandboxUserFiles(dir = path.join(os.homedir(), '.local/state/agent-manager/sandbox-user')) {
  fs.mkdirSync(dir, { recursive: true });
  const uid = process.getuid();
  const gid = process.getgid();
  const wanted = {
    passwd: [path.join(dir, 'passwd'), `sandbox:x:${uid}:${gid}:sandbox:/tmp/sandbox-home:/bin/sh\n`],
    group: [path.join(dir, 'group'), `sandbox:x:${gid}:\n`],
  };
  const out = {};
  for (const [key, [file, content]] of Object.entries(wanted)) {
    let current = null;
    try {
      current = fs.readFileSync(file, 'utf8');
    } catch (e) {
      current = null;
    }
    if (current !== content) {
      const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, file);
    }
    out[key] = file;
  }
  return out;
}

// Builds a bwrap argv from a bind list. Read-only binds are applied first, writable binds
// second -- bwrap applies binds in argv order, so a writable bind whose path is NESTED
// inside an already-bound read-only tree correctly overrides just that subpath (this is
// how <repoRoot>/.git/worktrees/<name> gets to be writable while the rest of
// <repoRoot>/.git stays read-only -- see adhoc-agentic-draft.js's own comment on why that
// specific split is needed). Silently skips any bind path that doesn't exist on disk
// (e.g. /lib64 isn't present on every distro) rather than erroring -- a missing optional
// path is not a reason to fail the whole sandbox. Also auto-adds the linked-worktree .git
// split (see linkedWorktreeBinds) when workDir is a worktree, so git status/diff have
// read access to the shared main .git and write access to the worktree-local gitdir --
// without that, git inside the sandbox errors "not a git repository" or fails to refresh
// the worktree's index/HEAD (adhoc-brain-dump-bd-1788863683714 acceptance criterion 4).
function buildBwrapArgs({ workDir, readOnlyBinds = [], writableBinds = [], env = {}, userFilesDir }) {
  const wt = linkedWorktreeBinds(workDir, writableBinds);
  const callerWritable = writableBinds;
  readOnlyBinds = [...readOnlyBinds, ...wt.readOnlyBinds];
  writableBinds = [...writableBinds, ...wt.writableBinds];
  const args = [];
  // Before the binds: a later --dev would hide a work or temp folder under /dev/shm (the merge checker's trials use one).
  args.push('--dev', '/dev');
  for (const p of readOnlyBinds) {
    if (fs.existsSync(p)) args.push('--ro-bind', p, p);
  }
  for (const p of writableBinds) {
    if (fs.existsSync(p)) args.push('--bind', p, p);
  }
  // The files that tell git where its folder and config are stay read-only: the pipeline runs git on the host in this worktree, and a draft
  // that rewrote one of them would choose the config that git obeys. Bound last, so they win over the writable binds.
  if (wt.writableBinds.length) {
    const [gitDir] = wt.writableBinds;
    // git reads config.worktree where the repo turns extensions.worktreeConfig on. It must exist to be bound, or the command would create it.
    try { fs.writeFileSync(path.join(gitDir, 'config.worktree'), '', { flag: 'a' }); } catch { /* unwritable git folder: nothing can create it either */ }
    for (const p of [path.join(workDir, '.git'), ...['commondir', 'gitdir', 'config.worktree'].map((n) => path.join(gitDir, n))]) {
      if (fs.existsSync(p)) args.push('--ro-bind', p, p);
    }
  }
  // A command can run in a sub-folder of the worktree it may write (review runs a package's tests from the package folder), so the .git file
  // of every writable folder is locked too, not only the command's own.
  for (const root of callerWritable.filter((p) => p !== workDir)) {
    const dotGit = path.join(root, '.git');
    let entry = null;
    try { entry = fs.lstatSync(dotGit); } catch { entry = null; }
    if (entry && entry.isFile()) args.push('--ro-bind', dotGit, dotGit);
  }
  // The sandbox's own one-line passwd and group (see sandboxUserFiles). Added last, so they win
  // over any /etc bind a caller passed in. If the folder cannot be written, neither is bound.
  let userFiles = null;
  try {
    userFiles = sandboxUserFiles(userFilesDir);
  } catch (e) {
    process.stderr.write(`sandbox: could not write the sandbox user files, so /etc/passwd and /etc/group are not replaced inside the sandbox: ${e.message}\n`);
  }
  if (userFiles) {
    args.push('--ro-bind', userFiles.passwd, '/etc/passwd', '--ro-bind', userFiles.group, '/etc/group');
  }
  args.push(
    '--tmpfs', '/tmp/sandbox-home',
    '--proc', '/proc',
    '--unshare-pid',
    // A PID namespace does not contain signal 0 / kill(-pgrp): without its own session the command stays in the caller's process group.
    '--new-session',
    '--die-with-parent',
    '--chdir', workDir,
    // Without --clearenv, bwrap inherits the FULL parent environment by default -- every
    // explicit --setenv below would then just be adding to whatever secrets already sat
    // in the calling process's env, not replacing them. Cleared first so the sandboxed
    // child's env is exactly and only what's passed here, nothing inherited.
    '--clearenv',
    '--setenv', 'HOME', '/tmp/sandbox-home',
  );
  for (const [key, value] of Object.entries(env)) {
    if (value != null) args.push('--setenv', key, String(value));
  }
  return args;
}

// A finished spawnSync of a wrapped command: the sentence to record when bwrap could not build the sandbox (so the command never ran), else null.
// Such a run is not a test result: without this it reads as 'the tests failed'.
function isolationFailure(r) {
  if (!r || r.status === 0 || r.stdout || !/^bwrap: /.test(r.stderr || '')) return null;
  return `no process isolation, so nothing was run: ${r.stderr.split('\n')[0].slice(0, 200)}`;
}

/**
 * Wraps `bin`/`args` to run under bwrap with the given bind list, or reports the sandbox
 * unavailable so the caller can decide whether to fail open or closed (see adhoc-agentic-
 * draft.js: this pipeline fails open with a loud, visible warning -- a hardening layer on
 * top of existing behavior should never become a new single point of failure that halts
 * real work if bwrap is missing on a given host).
 * @returns {{available: true, command: string, args: string[]} | {available: false}}
 */
function wrapWithSandbox(bin, binArgs, opts) {
  const tasksMax = readLimitSetting(TASKS_MAX_SETTING, /^[1-9][0-9]*$/, 'a positive whole number');
  const memoryMax = readLimitSetting(MEMORY_MAX_SETTING, /^[1-9][0-9]*[KMGTPE]?$/, 'a positive whole number, optionally with one suffix K, M, G, T, P or E');
  const bwrap = bwrapPath();
  if (tasksMax === null && memoryMax === null) {
    if (!bwrap) return { available: false };
    return { available: true, command: bwrap, args: [...buildBwrapArgs(opts), '--', bin, ...binArgs] };
  }
  // A limit is set, so the run must carry it. A missing tool stops the run here; it never falls back to an unlimited run.
  if (!bwrap) throw new Error('sandbox: a process or memory limit is set but bwrap is not on PATH, so the run was not started');
  const systemdRun = systemdRunPath();
  if (!systemdRun) throw new Error('sandbox: a process or memory limit is set but the systemd-run scope could not be made (systemd-run is not on PATH), so the run was not started');
  // --quiet stops systemd-run printing "Running as unit" on stderr; --expand-environment=no stops it expanding $ in the command's own arguments.
  const scope = ['--user', '--scope', '--quiet', '--expand-environment=no'];
  if (tasksMax !== null) scope.push('-p', `TasksMax=${tasksMax}`);
  if (memoryMax !== null) scope.push('-p', `MemoryMax=${memoryMax}`);
  return { available: true, command: systemdRun, args: [...scope, '--', bwrap, ...buildBwrapArgs(opts), '--', bin, ...binArgs] };
}

module.exports = { bwrapPath, wrapWithSandbox, isolationFailure, buildBwrapArgs, clearBwrapPathCache, clearSystemdRunPathCache, linkedWorktreeBinds, registeredWorktreeGitDir, sandboxUserFiles };
