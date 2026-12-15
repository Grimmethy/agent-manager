'use strict';

// What the read-only Schedule view shows (FF-6 of single-schedule-source): one row per registry entry with its next due time, last run,
// last result and overdue flag, and the "Polls remaining" list (every interval entry, with what should replace it). Reads only.
//
// CLI: node src/schedule-view.js -> the view as JSON (python/dashboard/routes/schedule.py serves it).

const fs = require('fs');
const path = require('path');
const { loadSchedule } = require('./schedule-loader');
const { defaultLedgerPath, processStart } = require('./schedule-ledger');
const { flagsFor, graceMs } = require('./schedule-watch');
const { stateDir, pipelineStopped } = require('./drain-registry');
const { registryPolls } = require('./lib/poll-detector');

const cadenceText = (c) => {
  if (c.every) return `every ${c.every.interval}`;
  if (c.at) return c.at.weekday === undefined ? `daily at ${c.at.time}` : `weekly, day ${c.at.weekday} at ${c.at.time}`;
  return `rule ${c.rule.name}`;
};
const jobText = (j) => (j['queue-task'] ? `files a task in ${j['queue-task'].pipeline}` : [j['run-command'].command, ...(j['run-command'].args || [])].join(' '));

// The ledger as it is. Unlike the scheduler, a reader never moves a damaged file; it says so.
function readRecords(file) {
  try {
    return { records: JSON.parse(fs.readFileSync(file, 'utf8')).entries || {} };
  } catch (e) {
    return e.code === 'ENOENT' ? { records: {} } : { records: {}, error: `the run ledger cannot be read: ${e.message}` };
  }
}

function view({ env = process.env, now = Date.now(), schedulePath = env.SCHEDULE_PATH || path.join(__dirname, '..', 'schedule.json'), alive = (pid) => processStart(pid) !== null } = {}) {
  const registry = loadSchedule(schedulePath);
  const { records, error } = readRecords(defaultLedgerPath(env));
  const entries = registry.ok ? registry.entries : [];
  const flags = flagsFor(entries, records, { now, grace: graceMs(env) });
  let pid = 0;
  try { pid = Number(fs.readFileSync(path.join(stateDir(env), 'pids', 'drain-scheduler.pid'), 'utf8')); } catch { /* not running */ }
  return {
    schedulerRunning: Boolean(pid) && alive(pid),
    pipelineStopped: pipelineStopped(env),
    errors: [registry.ok ? null : registry.error, error || null].filter(Boolean),
    entries: entries.map((e) => {
      const rec = records[e.id] || {};
      return {
        id: e.id,
        cadence: cadenceText(e.cadence),
        job: jobText(e.job),
        nextDueAt: rec.nextDueAt || null,
        lastRunAt: rec.lastRunAt || null,
        lastResult: rec.lastResult || null,
        lastError: rec.lastError || null,
        consecutiveFailures: rec.consecutiveFailures || 0,
        running: rec.running === true,
        overdueSince: (flags[e.id] && flags[e.id].overdueSince) || null,
        problem: rec.configError || null,
      };
    }),
    // The poll detector reads the registry, so what this lists is what it counts as a poll.
    polls: registryPolls(entries).map((f) => ({ id: f.id, interval: f.interval, replaceWith: f.reason || 'none yet' })),
  };
}

if (require.main === module) process.stdout.write(`${JSON.stringify(view())}\n`);

module.exports = { view, cadenceText, jobText };
