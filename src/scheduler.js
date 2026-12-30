'use strict';

// The scheduler worker: the one process that runs the jobs in schedule.json (FF-3 of single-schedule-source).
//
// It holds ONE timer, set to the next due time across all entries, and wakes early when the registry file changes or a job ends. Nothing is polled.
// A run-command job is a child process (its output goes to ~/.local/state/agent-manager/scheduler-logs/<id>.log); a queue-task job files a task
// record into a registered project's pipeline. One entry that cannot be worked out or that fails never stops the others.
//
// Who starts it: scripts/scheduler-ensure.sh, from the watchdog's plugin loop (one copy, under a lock). It writes drain-scheduler.pid so that
// scripts/stop.sh stops it with the pipeline. When its own source files, or any other module of this folder it has loaded, change it exits once no job is running, and is started again with the new code.
//
// Kill switch: AGENT_MANAGER_SCHEDULER=off. Registry: SCHEDULE_PATH, else <repo>/schedule.json. Ledger: see schedule-ledger.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { loadSchedule } = require('./schedule-loader');
const { createLedger } = require('./schedule-ledger');
const { dueState } = require('./schedule-next-due');
const { pipelineStopped, stateDir } = require('./drain-registry');
const { timerStillOn } = require('./schedule-cutover');

// The longest delay setTimeout accepts; a later due time is reached in more than one sleep.
const MAX_TIMER_MS = 2147483647;
// Several file events arrive for one save or one checkout; they are handled once.
const SETTLE_MS = 500;
const OUTPUT_TAIL_BYTES = 400;
const OWN_CODE = /^(scheduler|schedule-[a-z-]+)\.js$/;
const REPO_ROOT = path.join(__dirname, '..');

// Is `name`, a file in `dir`, a code change for this scheduler? Its own files always are. Any other .js module of the folder counts when the running
// process has loaded it (`loadedKeys` is require.cache's keys). Test files never count. Pure: the loaded keys are passed in, so a test can fix them.
function codeChangeCounts(name, loadedKeys, dir = __dirname) {
  if (OWN_CODE.test(name)) return true;
  if (!name.endsWith('.js') || name.endsWith('.test.js')) return false;
  return loadedKeys.includes(path.join(dir, name));
}

const safeName = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, '_');

function readTail(file, from) {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(from, size - OUTPUT_TAIL_BYTES);
    const buf = Buffer.alloc(Math.max(0, size - start));
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    return buf.toString('utf8').trim();
  } catch {
    return '';
  }
}

// Runs one run-command job. Resolves (never rejects) with { ok, error } when the process has ended.
function runCommand(entry, { cwd = REPO_ROOT, logDir, env = process.env, onStart = () => {} }) {
  const job = entry.job['run-command'];
  return new Promise((resolve) => {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const logFile = path.join(logDir, `${safeName(entry.id)}.log`);
      const fd = fs.openSync(logFile, 'a');
      let child;
      let from = 0;
      try {
        fs.writeSync(fd, `--- ${new Date().toISOString()} ${entry.id}\n`);
        from = fs.fstatSync(fd).size;
        const command = job.command === 'node' ? process.execPath : job.command;
        child = spawn(command, job.args || [], { cwd, env: { ...env, ...(job.env || {}) }, stdio: ['ignore', fd, fd] });
      } finally {
        fs.closeSync(fd);
      }
      child.once('error', (e) => resolve({ ok: false, error: `could not start: ${e.message}` }));
      child.once('exit', (code, signal) => {
        if (code === 0) resolve({ ok: true });
        else resolve({ ok: false, error: `${signal ? `ended by ${signal}` : `exit ${code}`}: ${readTail(logFile, from)}` });
      });
      onStart(child.pid);
    } catch (e) {
      resolve({ ok: false, error: `could not start: ${e.message}` });
    }
  });
}

// Files the task of a queue-task job. `pipeline` names a registered project: its label, its repo folder name or its repo path.
function queueTask(entry, { projectsPath = path.join(REPO_ROOT, 'projects.json'), queueAdhocTask = require('./queue-adhoc-task').queueAdhocTask } = {}) {
  const job = entry.job['queue-task'];
  try {
    if (!job.prompt) return { ok: false, error: 'the queue-task entry has no "prompt", so there is no task to file' };
    const projects = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
    const project = projects.find((p) => [p.label, p.repoRoot, p.repoRoot && path.basename(p.repoRoot)].includes(job.pipeline));
    if (!project) return { ok: false, error: `unknown pipeline "${job.pipeline}": not a registered project` };
    queueAdhocTask({
      title: job.title || `Scheduled job ${entry.id}`,
      promptContext: { rawText: job.prompt },
      premiumPriority: job.priority === 'premium',
      premiumSetBy: 'source',
      raisedFrom: `schedule:${entry.id}`,
      project: project.label,
    }, { pipelineDir: project.pipelineDir, domainsPath: project.domainsPath || path.join(project.pipelineDir, 'task-domains.json') });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `could not file the task: ${e.message}` };
  }
}

function createScheduler({
  schedulePath,
  ledger,
  node = 'wok',
  now = Date.now,
  run,
  file,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  rules = {},
  log = (line) => process.stderr.write(`[scheduler] ${line}\n`),
  notify = () => {},
  onIdle = () => {},
  refusal = timerStillOn,
}) {
  let entries = [];
  let timer = null;
  let stopped = false;
  const running = new Set();
  const configErrors = new Map();

  // Reads the registry again. A registry that cannot be loaded keeps the entries of the last good one and is reported.
  function reload() {
    const result = loadSchedule(schedulePath);
    if (!result.ok) {
      log(`${result.error} (keeping the ${entries.length} entries loaded before)`);
      notify({ level: 'urgent', key: 'scheduler-registry', title: 'The schedule file cannot be loaded', text: result.error });
      return false;
    }
    entries = result.entries.filter((e) => e.node === node);
    log(`loaded ${entries.length} entries from ${schedulePath}`);
    return true;
  }

  const stateOf = (entry) => {
    const rec = ledger.ensure(entry.id);
    return dueState(entry.cadence, {
      now: now(),
      firstSeen: Date.parse(rec.firstSeen),
      scheduledFrom: rec.scheduledFrom ? Date.parse(rec.scheduledFrom) : null,
      rules,
    });
  };

  function finished(entry, result) {
    running.delete(entry.id);
    try {
      ledger.markFinished(entry.id, result);
      log(result.ok ? `${entry.id}: ok` : `${entry.id}: failed: ${result.error}`);
    } catch (e) {
      log(`${entry.id}: the result could not be recorded: ${e.message}`);
    }
  }

  function start(entry, missedCount) {
    if (!ledger.markStarted(entry.id, { missedCount, heldByCaller: running.has(entry.id) })) {
      log(`${entry.id}: still running, this occurrence is skipped`);
      return;
    }
    log(`${entry.id}: starting${missedCount ? ` (once, for ${missedCount + 1} missed times)` : ''}`);
    if (entry.job['queue-task']) {
      ledger.setPid(entry.id, process.pid);
      finished(entry, file(entry));
      return;
    }
    running.add(entry.id);
    const done = (result) => {
      finished(entry, result);
      tick();
      if (running.size === 0) onIdle();
    };
    Promise.resolve()
      .then(() => run(entry, { onStart: (pid) => ledger.setPid(entry.id, pid) }))
      .then(done, (e) => done({ ok: false, error: e.message }));
  }

  // Runs what is due, then sleeps until the next due time.
  function tick() {
    if (stopped) return;
    if (timer !== null) clearTimer(timer);
    timer = null;
    let next = Infinity;
    for (const entry of entries) {
      try {
        let state = stateOf(entry);
        // Asked when the registry is loaded and again each time the entry comes due, so a timer switched back on is seen before a run.
        const refused = entry.migratedFrom ? refusal(entry.migratedFrom) : null;
        if (refused) {
          if (state.due) {
            ledger.skip(entry.id);
            state = stateOf(entry);
          }
          next = Math.min(next, state.dueAt);
          if (configErrors.get(entry.id) !== refused) log(`${entry.id}: ${refused}`);
          configErrors.set(entry.id, refused);
          ledger.setSchedule(entry.id, { nextDueAt: state.dueAt, configError: refused });
          continue;
        }
        if (state.due) {
          start(entry, state.missedCount);
          state = stateOf(entry);
        }
        next = Math.min(next, state.dueAt);
        ledger.setSchedule(entry.id, { nextDueAt: state.dueAt });
        configErrors.delete(entry.id);
      } catch (e) {
        // One broken entry: record it on that entry and go on with the others.
        if (configErrors.get(entry.id) !== e.message) log(`${entry.id}: ${e.message}`);
        configErrors.set(entry.id, e.message);
        try { ledger.setSchedule(entry.id, { configError: e.message }); } catch (again) { log(`${entry.id}: not recorded: ${again.message}`); }
      }
    }
    if (next !== Infinity) timer = setTimer(tick, Math.min(MAX_TIMER_MS, Math.max(0, next - now())));
  }

  return {
    start() { reload(); tick(); },
    changed() { reload(); tick(); },
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
    idle: () => running.size === 0,
  };
}

// Calls onChange once, shortly after a file in `dir` whose name passes `match` changes. The folder is watched (not the file), because a
// checkout or an editor replaces the file.
function watchFolder(dir, match, onChange, onError) {
  let pending = null;
  const watcher = fs.watch(dir, (event, name) => {
    if (!name || !match(String(name))) return;
    clearTimeout(pending);
    pending = setTimeout(onChange, SETTLE_MS);
  });
  watcher.on('error', onError);
  return watcher;
}

function main(env = process.env) {
  if (String(env.AGENT_MANAGER_SCHEDULER || '').trim().toLowerCase() === 'off') return;
  if (pipelineStopped(env)) return;
  const state = stateDir(env);
  const pidFile = path.join(state, 'pids', 'drain-scheduler.pid');
  const logDir = path.join(state, 'scheduler-logs');
  const schedulePath = env.SCHEDULE_PATH || path.join(REPO_ROOT, 'schedule.json');
  const log = (line) => process.stderr.write(`${new Date().toISOString()} [scheduler] ${line}\n`);
  const notify = (message) => { require('./notify').notify(message, { env }).catch((e) => log(`notification failed: ${e.message}`)); };

  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, String(process.pid));
  const leave = (why, code = 0) => {
    log(why);
    try { if (fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(pidFile); } catch { /* already gone */ }
    process.exit(code);
  };

  const ledger = createLedger({
    onCorrupt: ({ aside, error }) => {
      log(`the run ledger could not be read (${error}); moved to ${aside}`);
      notify({ level: 'urgent', key: 'scheduler-ledger', title: 'The schedule run ledger was damaged', text: `Moved to ${aside}: ${error}` });
    },
  });

  let codeChanged = false;
  const restartIfIdle = () => { if (codeChanged && scheduler.idle()) leave('the scheduler code changed: exiting so it is started again with the new code'); };
  const scheduler = createScheduler({
    schedulePath,
    ledger,
    node: env.AGENT_MANAGER_NODE_ID || 'wok',
    run: (entry, hooks) => runCommand(entry, { ...hooks, logDir, env }),
    file: (entry) => queueTask(entry),
    log,
    notify,
    onIdle: restartIfIdle,
  });

  process.on('SIGTERM', () => leave('SIGTERM: stopping'));
  process.on('SIGINT', () => leave('SIGINT: stopping'));
  const failWatch = (e) => leave(`file watch failed: ${e.message}`, 1);
  watchFolder(path.dirname(schedulePath), (name) => name === path.basename(schedulePath), () => scheduler.changed(), failWatch);
  watchFolder(__dirname, (name) => codeChangeCounts(name, Object.keys(require.cache)), () => { codeChanged = true; restartIfIdle(); }, failWatch);
  log(`running (pid ${process.pid}), ledger ${ledger.file}`);
  scheduler.start();
}

if (require.main === module) main();

module.exports = { createScheduler, runCommand, queueTask, watchFolder, main, OWN_CODE, codeChangeCounts };
