'use strict';

// The watchdog's look at the scheduler (FF-4 of single-schedule-source). It schedules nothing and runs no job: it reads the run ledger and
// tells the owner when
//   - a job is overdue: its next due time passed more than the grace period ago and it is not running;
//   - a job has failed twice or more in a row;
//   - a job cannot be worked out or is refused (the ledger's configError);
//   - the scheduler itself has not been running for longer than the grace period.
// Starting a dead scheduler again is scripts/scheduler-ensure.sh, which runs this after that. Each thing is told once, until it clears.
//
// State: ~/.local/state/agent-manager/schedule-watch.json { flags, told, schedulerDownSince } (the read-only Schedule view reads the flags).
// Grace: AGENT_MANAGER_SCHEDULE_GRACE_MINUTES, default 15.

const fs = require('fs');
const path = require('path');
const { loadSchedule } = require('./schedule-loader');
const { createLedger, processStart } = require('./schedule-ledger');
const { writeJsonAtomicSync } = require('./atomic-write');
const { stateDir, pipelineStopped } = require('./drain-registry');

const DEFAULT_GRACE_MINUTES = 15;
const FAILURES_IN_A_ROW = 2;
// notify() reasons after which the message is tried again on the next tick.
const NOT_DELIVERED = ['error', 'rate-limited'];

const watchStatePath = (env = process.env) => path.join(stateDir(env), 'schedule-watch.json');

function graceMs(env = process.env) {
  const minutes = Number(env.AGENT_MANAGER_SCHEDULE_GRACE_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_GRACE_MINUTES) * 60000;
}

function readJson(file, otherwise) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return otherwise;
  }
}

// What is wrong now, per entry. `entries` are the registry's, `records` the ledger's.
function flagsFor(entries, records, { now, grace }) {
  const flags = {};
  for (const { id } of entries) {
    const rec = records[id];
    if (!rec) continue;
    const flag = {};
    const due = Date.parse(rec.nextDueAt);
    if (!rec.running && Number.isFinite(due) && now - due > grace) flag.overdueSince = rec.nextDueAt;
    if (rec.consecutiveFailures >= FAILURES_IN_A_ROW) flag.failing = { times: rec.consecutiveFailures, error: rec.lastError };
    if (rec.configError) flag.configError = rec.configError;
    if (Object.keys(flag).length) flags[id] = flag;
  }
  return flags;
}

// The messages the flags call for, each with the mark that says it has been told (a changed mark is told again).
function messagesFor(flags, schedulerDownSince, { now, grace }) {
  const out = [];
  const add = (key, mark, title, text) => out.push({ key, mark, message: { level: 'urgent', key: `schedule-${key}`, title, text } });
  for (const [id, flag] of Object.entries(flags)) {
    if (flag.overdueSince) add(`overdue:${id}`, flag.overdueSince, `Scheduled job ${id} is overdue`, `It was due at ${flag.overdueSince} and has not run.`);
    if (flag.failing) add(`failing:${id}`, 'failing', `Scheduled job ${id} keeps failing`, `${flag.failing.times} failures in a row. Last: ${flag.failing.error}`);
    if (flag.configError) add(`config:${id}`, flag.configError, `Scheduled job ${id} will not run`, flag.configError);
  }
  if (schedulerDownSince && now - Date.parse(schedulerDownSince) > grace) {
    add('scheduler-down', schedulerDownSince, 'The scheduler is not running', `No scheduler process since ${schedulerDownSince}. See scheduler-logs/scheduler.log.`);
  }
  return out;
}

async function check({
  env = process.env,
  now = Date.now(),
  schedulePath = env.SCHEDULE_PATH || path.join(__dirname, '..', 'schedule.json'),
  notify = (m) => require('./notify').notify(m, { env }),
  alive = (pid) => processStart(pid) !== null,
  log = (line) => process.stderr.write(`[schedule-watch] ${line}\n`),
} = {}) {
  const stateFile = watchStatePath(env);
  const before = readJson(stateFile, {});
  const registry = loadSchedule(schedulePath);
  const entries = registry.ok ? registry.entries : [];
  const ledger = createLedger({ env, onCorrupt: ({ aside, error }) => log(`ledger unreadable (${error}), moved to ${aside}`) });
  const grace = graceMs(env);

  const pid = Number(readJson(path.join(stateDir(env), 'pids', 'drain-scheduler.pid'), 0));
  const running = Boolean(pid) && alive(pid);
  const schedulerDownSince = running ? null : before.schedulerDownSince || new Date(now).toISOString();
  // An overdue job is told about even with no scheduler: that is when it matters.
  const flags = flagsFor(entries, ledger.read().entries, { now, grace });

  const told = {};
  for (const { key, mark, message } of messagesFor(flags, schedulerDownSince, { now, grace })) {
    if (before.told && before.told[key] === mark) {
      told[key] = mark;
      continue;
    }
    log(`${message.title}: ${message.text}`);
    const result = await notify(message);
    if (!(result && !result.sent && NOT_DELIVERED.includes(result.reason))) told[key] = mark;
  }

  const after = { flags, told, schedulerDownSince };
  if (JSON.stringify(after) !== JSON.stringify({ flags: before.flags, told: before.told, schedulerDownSince: before.schedulerDownSince })) {
    writeJsonAtomicSync(stateFile, after);
  }
  return after;
}

if (require.main === module) {
  if (!pipelineStopped()) {
    check().catch((e) => {
      process.stderr.write(`[schedule-watch] failed: ${e.message}\n`);
      process.exitCode = 1;
    });
  }
}

module.exports = { check, flagsFor, messagesFor, graceMs, watchStatePath, DEFAULT_GRACE_MINUTES };
