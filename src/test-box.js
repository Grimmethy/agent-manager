'use strict';

// Where test commands run drafted code outside the review: the sandbox the review runs a branch's tests in (src/sandbox.js), inside a box that can signal
// only its own processes. Only what is listed here or there is visible, so no settings file elsewhere on the machine can be read, and there is no network.
// Why: 2026-12-13 a drafted change removed a kill helper's pid guard, a unit test then signalled every process the user owns, and the whole login
// session ended, twice. The box is a new PID namespace with its own /proc (unshare), plus a new session (setsid): signal 0 goes to the caller's process
// group, which a PID namespace alone does not contain. A shell is the namespace's first process, so the command is an ordinary child with ordinary signal
// behaviour. When the command ends, or unshare is killed, the kernel ends everything left in the box. unshare holds SIGTERM blocked while it waits, so a
// time limit must use BOXED_SPAWN's killSignal. There is no unboxed fallback: a machine that cannot box runs none of this code and says why.
// Same box as agent-manager-pipeline-ops src/test-box.js. JavaScript, because this repo is JavaScript (P-2).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { bwrapPath, buildBwrapArgs, registeredWorktreeGitDir } = require('./sandbox.js');
const { externalDependencyLinks, codeBindPaths } = require('./lib/draft-sandbox.js');

const BOX = 'unshare';
const BOX_ARGS = ['--user', '--map-current-user', '--pid', '--fork', '--mount-proc', '--kill-child', '--', 'setsid', '--wait', 'sh', '-c', '"$@"; exit $?', 'test-box'];
const BOXED_SPAWN = { killSignal: 'SIGKILL' };   // spawn options every boxed run needs

const SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt'];
const SECRET_NAME = /TOKEN|SECRET|PASSW|CREDENTIAL|COOKIE|API_?KEY|_KEY$|WEBHOOK|SSH_AUTH_SOCK|DBUS_/i;
const SETTINGS_FILE = /(\.env($|\.)|^token$)/i;   // files in a checkout that hold keys; the examples stay readable
const SCRATCH_NAMES = ['HOME', 'TMPDIR', 'AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_APPLY_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR'];

const homes = () => [...new Set([os.homedir(), os.userInfo().homedir])];
const inScratch = (p) => [os.tmpdir(), '/tmp', '/dev/shm'].some((t) => path.resolve(p).startsWith(path.resolve(t) + path.sep));
const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

// The checkout or worktree holding `dir` (a package's tests may write beside their package). A home folder or / is never taken.
function runRoot(dir) {
  for (let d = path.resolve(dir); d !== path.dirname(d) && !homes().includes(d); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
  }
  return path.resolve(dir);
}

// The installed dependencies of the run. Taken only from a checkout the draft did not write: the main one git registered the worktree under, or the run's own
// folder when it is a main checkout. A link the draft put in its folder opens nothing by itself.
function dependencyBinds(root, cwd) {
  const gitDir = registeredWorktreeGitDir(root);
  const trusted = gitDir ? path.dirname(path.dirname(path.dirname(gitDir))) : root;
  if (!gitDir && !fs.existsSync(path.join(root, '.git', 'HEAD'))) return { reads: [], caches: [] };
  const reads = [];
  const caches = [];
  for (const rel of new Set(['', path.relative(root, cwd)])) {
    for (const dep of ['node_modules', '.venv']) {
      const real = realOrNull(path.join(trusted, rel, dep));
      if (!real || path.basename(real) !== dep) continue;
      reads.push(real);
      // vitest writes its cache inside node_modules: give each run an empty one of its own over the read-only folder.
      if (dep === 'node_modules' && fs.existsSync(path.join(real, 'vite'))) {
        for (const name of ['.vite', '.vite-temp']) {
          try { fs.mkdirSync(path.join(real, name), { recursive: true }); caches.push(path.join(real, name)); } catch { /* the run then says it cannot write there */ }
        }
      }
    }
  }
  for (const link of externalDependencyLinks(trusted)) reads.push(...codeBindPaths(link.target));
  return { reads, caches };
}

// The bwrap argv for one run. cwd and env are those the command is started with; readOnly: nothing is writable (the probe).
function containArgs({ cwd = process.cwd(), env = process.env, readOnly = false } = {}) {
  const dir = path.resolve(cwd);
  const root = readOnly ? dir : runRoot(dir);
  const deps = readOnly ? { reads: [], caches: [] } : dependencyBinds(root, dir);
  const writable = readOnly || homes().includes(root) || root === path.parse(root).root ? [] : [root];
  if (!readOnly) for (const name of SCRATCH_NAMES) if (env[name] && inScratch(env[name])) writable.push(path.resolve(env[name]));
  const args = ['--tmpfs', '/tmp', ...buildBwrapArgs({ workDir: dir, readOnlyBinds: [...SYSTEM, path.dirname(path.dirname(process.execPath)), ...deps.reads], writableBinds: writable, inheritEnv: true })];
  for (const p of deps.caches) if (!p.startsWith(root + path.sep)) args.push('--tmpfs', p);
  // A main checkout: the draft does not rewrite what the host's next git runs, and the settings files that hold keys are covered.
  try {
    if (!readOnly && fs.lstatSync(path.join(root, '.git')).isDirectory()) {
      args.push('--ro-bind', path.join(root, '.git'), path.join(root, '.git'));
      for (const f of fs.readdirSync(root, { withFileTypes: true })) if (f.isFile() && SETTINGS_FILE.test(f.name) && !f.name.endsWith('.example')) args.push('--ro-bind', '/dev/null', path.join(root, f.name));
    }
  } catch { /* no .git here */ }
  // A dependency link may name its folder through another link (a repo registered under a symlinked path). Only the real folder is bound, so give that
  // name inside the box too, as a link to the folder already shown; without it the run fails and the build is blamed.
  if (!readOnly) {
    for (const base of new Set([root, dir])) {
      for (const dep of ['node_modules', '.venv']) {
        try {
          const link = path.join(base, dep);
          const named = path.resolve(base, fs.readlinkSync(link));
          const real = fs.realpathSync(link);
          if (named !== real && deps.reads.includes(real)) args.push('--symlink', real, named);
        } catch { /* not a link */ }
      }
    }
  }
  args.push('--unshare-net', '--unshare-ipc');
  for (const name of new Set([...Object.keys(env), ...Object.keys(process.env)])) if (SECRET_NAME.test(name)) args.push('--unsetenv', name);
  return args;
}

// The first thing the command's shell writes. A failed run without it never reached the command: the sandbox did not come up, which says nothing about the code.
const STARTED = 'test-box:started';
const didNotStart = (stderr) => !String(stderr || '').includes(STARTED);

// where: { cwd, env }, those the command is started with. There is no uncontained fallback: with no bwrap the probe below fails and nothing runs.
// The inner sh makes a missing program exit 127, as it did before.
const boxed = (cmd, args, where) => ({ cmd: BOX, args: [...BOX_ARGS, bwrapPath() || 'bwrap', ...containArgs(where), '--', 'sh', '-c', `echo ${STARTED} >&2; exec "$@"`, 'test-box', cmd, ...args] });

const ownNamespace = () => fs.readlinkSync('/proc/self/ns/pid');

// null when this machine can box, else the sentence a result records instead of running anything. It proves the isolation by looking from inside (the
// namespace differs, the process group is not an outside one); it never signals anything. `timeoutMs` is the time limit of the run being asked about.
function isolationError(timeoutMs, hostNamespace = ownNamespace) {
  const why = (text) => `no process isolation: ${text}`;
  try {
    const probe = boxed('sh', ['-c', 'readlink /proc/self/ns/pid && cat /proc/self/stat'], { cwd: '/usr', readOnly: true });
    const r = spawnSync(probe.cmd, probe.args, { encoding: 'utf8', timeout: timeoutMs, ...BOXED_SPAWN });
    if (r.error) return why(`unshare could not run: ${r.error.message}`);
    if (r.status !== 0) return why(`unshare exited ${r.status}: ${String(r.stderr || '').trim().split('\n').pop().slice(0, 200)}`);
    const [ns, stat] = String(r.stdout || '').split('\n');
    if (!/^pid:\[\d+\]$/.test(ns) || ns === hostNamespace()) return why('the probe did not run in its own PID namespace');
    const group = Number(String(stat || '').slice(String(stat || '').lastIndexOf(')') + 2).split(' ')[2]);
    if (!(group > 0)) return why('the probe stayed in a process group from outside the box');
    return null;
  } catch (e) {
    return why(String((e && e.message) || e));
  }
}

module.exports = { boxed, isolationError, didNotStart, BOXED_SPAWN, BOX_ARGS, STARTED };
