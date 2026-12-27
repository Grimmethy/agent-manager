'use strict';

// blocked-retry-trigger.js -- the per-project drain for blocked-task retries (step 1 of 3: the module only, no caller yet).
//
// drain({ waitForChangeFn, runFn, logFn, projects, envFor }) keeps one state per project:
//   idle             no run in flight
//   running          one run in flight, nothing queued
//   running+pending  one run in flight and an event arrived during it: exactly one more run follows
// So an event during a run causes exactly one more run, and no two runs of one project overlap. A failing run is logged with
// the project name, the project returns to idle, and the other projects keep going.
//
// Start: each project whose queue/blocked/ holds a .json file gets one run. Then waitForChangeFn(onEvent) delivers events by
// project name for as long as it lives. There is no timer in this module.
//
// CLI: node src/blocked-retry-trigger.js --drain <pipelineDir> <instancesDir>
//   The per-project environment comes from `node src/pool-projects.js --env-args <pipelineDir> <instancesDir>` (one env argv
//   token per line, passed straight to `env`). The run command is AGENT_MANAGER_BLOCKED_RETRY_CMD, run with `sh -c` in the
//   project's repo. Events come from fs.watch on each project's queue/blocked/ directory that exists.
//   If any --env-args call fails, the CLI exits 1 before any run starts.
//
// Node built-ins only; pool-projects.js is loaded by the CLI only.

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const BLOCKED_SUBDIR = path.join('queue', 'blocked');
const POOL_PROJECTS = path.join(__dirname, 'pool-projects.js');

function hasBlockedFiles(pipelineDir) {
  try {
    return fs.readdirSync(path.join(pipelineDir, BLOCKED_SUBDIR)).some((n) => n.endsWith('.json'));
  } catch { return false; }
}

function errText(err) { return err && err.message ? err.message : String(err); }

async function drain({ waitForChangeFn, runFn, logFn = () => {}, projects, envFor }) {
  const state = new Map();
  for (const p of projects) state.set(p.name, { status: 'idle', pending: false });
  const inflight = new Set();

  async function runLoop(name, st) {
    do {
      st.pending = false;
      try {
        await runFn(name, envFor(name));
      } catch (err) {
        logFn(`blocked-retry: run for ${name} failed: ${errText(err)}`);
      }
    } while (st.pending);
    st.status = 'idle';
  }

  // Projects whose event arrived at any time; the start list skips these (their event run already covers them).
  const eventSeen = new Set();

  // Starts a run for name now (its state must be idle). Returns the job promise; runLoop never rejects.
  function start(name) {
    const st = state.get(name);
    st.status = 'running';
    const job = runLoop(name, st).finally(() => inflight.delete(job));
    inflight.add(job);
    return job;
  }

  function request(name) {
    const st = state.get(name);
    if (!st) return;
    eventSeen.add(name);
    if (st.status === 'running') { st.pending = true; return; }
    start(name);
  }

  // waitForChangeFn is called FIRST, before any start run, so no event during the start phase is lost.
  // Its failure is caught here and handled after the start runs.
  const watcher = (async () => waitForChangeFn((name) => request(name)))()
    .then(() => null, (err) => ({ err }));

  // Start runs: one project after another, in projects-list order. The next one starts when the previous one has ended,
  // also when it failed (runLoop logs that failure with the project name). A project whose event already arrived is skipped.
  for (const p of projects) {
    if (eventSeen.has(p.name)) continue;
    if (!hasBlockedFiles(p.pipelineDir)) continue;
    await start(p.name);
  }

  const failed = await watcher;
  if (failed) {
    logFn(`blocked-retry: watcher failed: ${errText(failed.err)}`);
    await Promise.all([...inflight]);
    throw failed.err;
  }
  await Promise.all([...inflight]);
}

// ---- CLI ----

function realOr(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function envTokensFor(pipelineDir, instancesDir) {
  const r = spawnSync(process.execPath, [POOL_PROJECTS, '--env-args', pipelineDir, instancesDir], { encoding: 'utf8' });
  if (r.status !== 0) {
    const why = (r.error && r.error.message) || String(r.stderr || '').trim();
    throw new Error(`--env-args failed for ${pipelineDir} (exit ${r.status}): ${why}`);
  }
  return String(r.stdout).split('\n').filter((l) => l !== '');
}

function fsWatchWaiter(projects, { watch = (d, l) => fs.watch(d, l), exists = (f) => fs.existsSync(f) } = {}) {
  return (onEvent) => new Promise((_resolve, reject) => {
    const watchers = [];
    try {
      for (const p of projects) {
        const dir = path.join(p.pipelineDir, BLOCKED_SUBDIR);
        if (!fs.existsSync(dir)) continue;
        const w = watch(dir, (eventType, filename) => {
          // Only a rename of a .json that exists now starts a run. An in-place rewrite (change) and a removal (rename, file gone) do not.
          if (eventType !== 'rename') return;
          if (typeof filename !== 'string' || !filename.endsWith('.json')) return;
          if (!exists(path.join(dir, filename))) return;
          onEvent(p.name);
        });
        w.on('error', reject);
        watchers.push(w);
      }
    } catch (err) { reject(err); return; }
    if (watchers.length === 0) reject(new Error('no queue/blocked directory to watch'));
  });
}

async function cliMain(argv) {
  const [flag, pipelineDir, instancesDir] = argv;
  if (flag !== '--drain' || !pipelineDir || !instancesDir) {
    console.error('usage: node src/blocked-retry-trigger.js --drain <pipelineDir> <instancesDir>');
    return 2;
  }
  const cmd = process.env.AGENT_MANAGER_BLOCKED_RETRY_CMD;
  if (!cmd) {
    console.error('blocked-retry-trigger: AGENT_MANAGER_BLOCKED_RETRY_CMD is not set (the per-project run command)');
    return 2;
  }

  const { registeredProjects } = require('./pool-projects.js');
  const projects = registeredProjects({ active: { repoRoot: '', pipelineDir: '' } })
    .map((p) => ({ name: p.label, pipelineDir: p.pipelineDir, repoRoot: p.repoRoot }));
  if (!projects.some((p) => realOr(p.pipelineDir) === realOr(pipelineDir))) {
    projects.unshift({ name: path.basename(pipelineDir), pipelineDir, repoRoot: process.env.AGENT_MANAGER_REPO_ROOT || process.cwd() });
  }

  // The main project inherits this watcher's environment: no settings lookup. Any other project whose lookup fails is logged and dropped.
  const envs = new Map();
  const mainDir = realOr(pipelineDir);
  const dropped = new Set();
  for (const p of projects) {
    if (realOr(p.pipelineDir) === mainDir) { envs.set(p.name, []); continue; }
    try {
      envs.set(p.name, envTokensFor(p.pipelineDir, instancesDir));
    } catch (err) {
      console.error(`blocked-retry: ${p.name} is not watched: ${errText(err)}`);
      dropped.add(p.name);
    }
  }
  for (let i = projects.length - 1; i >= 0; i--) {
    if (dropped.has(projects[i].name)) projects.splice(i, 1);
  }

  const runFn = (name, env) => new Promise((resolve, reject) => {
    const p = projects.find((x) => x.name === name);
    const child = spawn('env', [...env, 'sh', '-c', cmd], { cwd: p.repoRoot, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
  });

  try {
    await drain({
      waitForChangeFn: fsWatchWaiter(projects),
      runFn,
      logFn: (m) => console.error(m),
      projects,
      envFor: (name) => envs.get(name),
    });
    return 0;
  } catch (err) {
    console.error(`blocked-retry-trigger: ${errText(err)}`);
    return 1;
  }
}

module.exports = { drain, hasBlockedFiles, fsWatchWaiter };

if (require.main === module) {
  cliMain(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
