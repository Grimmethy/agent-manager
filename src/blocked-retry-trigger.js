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

  function request(name) {
    const st = state.get(name);
    if (!st) return;
    if (st.status === 'running') { st.pending = true; return; }
    st.status = 'running';
    const job = runLoop(name, st).finally(() => inflight.delete(job));
    inflight.add(job);
  }

  for (const p of projects) {
    if (hasBlockedFiles(p.pipelineDir)) request(p.name);
  }

  try {
    await waitForChangeFn((name) => request(name));
  } catch (err) {
    logFn(`blocked-retry: watcher failed: ${errText(err)}`);
    await Promise.all([...inflight]);
    throw err;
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

function fsWatchWaiter(projects) {
  return (onEvent) => new Promise((_resolve, reject) => {
    const watchers = [];
    try {
      for (const p of projects) {
        const dir = path.join(p.pipelineDir, BLOCKED_SUBDIR);
        if (!fs.existsSync(dir)) continue;
        const w = fs.watch(dir, () => onEvent(p.name));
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

  const envs = new Map();
  try {
    for (const p of projects) envs.set(p.name, envTokensFor(p.pipelineDir, instancesDir));
  } catch (err) {
    console.error(`blocked-retry-trigger: ${errText(err)}`);
    return 1;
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

module.exports = { drain, hasBlockedFiles };

if (require.main === module) {
  cliMain(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
