'use strict';

// Run ledger for the schedule registry: one record per entry id, in one JSON file written atomically. No timers: it only acts when the scheduler calls it.
//
// The file is machine state, not project state (a dashboard project switch must not make every job look never run):
//   AGENT_MANAGER_SCHEDULE_LEDGER, else ~/.local/state/agent-manager/schedule-ledger.json
//
//   { version: 1, entries: { <id>: { firstSeen, scheduledFrom, lastRunAt, lastFinishedAt, lastResult: 'ok'|'error'|null, lastError,
//                                    consecutiveFailures, running, pid, pidStart, skippedAt, skippedCount, missedCount, nextDueAt, configError } } }
//
// Times are ISO strings. A missing file is an empty ledger. A file that cannot be parsed is MOVED ASIDE (never deleted) and reported through
// onCorrupt, so one damaged write cannot stop every job.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write');

// Length of an error text kept on a record (the job's own log holds the whole output).
const MAX_ERROR_CHARS = 500;
const INTERRUPTED = 'interrupted: the process running it is gone, so the result is unknown';

function defaultLedgerPath(env = process.env) {
  return env.AGENT_MANAGER_SCHEDULE_LEDGER || path.join((env && env.HOME) || os.homedir(), '.local', 'state', 'agent-manager', 'schedule-ledger.json');
}

// The start time of a live process from /proc (field 22 of stat), or null when there is no such process. With the pid it names one process
// for good, so a reused pid is not taken for the job that was running. Reads only; no signal is sent.
function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${Number(pid)}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? null : fields[19];
  } catch {
    return null;
  }
}

function createLedger({ env = process.env, file = defaultLedgerPath(env), now = Date.now, startOf = processStart, onCorrupt = () => {} } = {}) {
  const iso = () => new Date(now()).toISOString();

  function read() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return { version: 1, entries: {} };
      throw e;
    }
    try {
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && data.entries && typeof data.entries === 'object') return data;
      throw new Error('no "entries" object');
    } catch (e) {
      const aside = `${file}.corrupt-${now()}`;
      fs.renameSync(file, aside);
      onCorrupt({ file, aside, error: e.message });
      return { version: 1, entries: {} };
    }
  }

  // Read, change one record, write. The scheduler is the only writer.
  function update(id, change) {
    const data = read();
    if (!Object.prototype.hasOwnProperty.call(data.entries, id)) {
      data.entries[id] = { firstSeen: iso(), scheduledFrom: null, lastResult: null, consecutiveFailures: 0, running: false };
    }
    const out = change(data.entries[id]);
    writeJsonAtomicSync(file, data);
    return out;
  }

  const stillRunning = (rec) => rec.running === true && Boolean(rec.pid) && startOf(rec.pid) === rec.pidStart;

  function fail(rec, error) {
    rec.lastResult = 'error';
    rec.lastError = String(error).slice(-MAX_ERROR_CHARS);
    rec.consecutiveFailures = (Number(rec.consecutiveFailures) || 0) + 1;
  }

  return {
    file,
    read,
    ensure: (id) => update(id, (rec) => ({ ...rec })),
    // true = the caller may run it now. false = it is still running (its process is alive, or the caller says it still holds it): the
    // occurrence is recorded as skipped and will not be run later.
    markStarted(id, { missedCount = 0, heldByCaller = false } = {}) {
      return update(id, (rec) => {
        const at = iso();
        rec.scheduledFrom = at;
        if (heldByCaller || stillRunning(rec)) {
          rec.skippedAt = at;
          rec.skippedCount = (rec.skippedCount || 0) + 1;
          return false;
        }
        if (rec.running === true) fail(rec, INTERRUPTED);
        Object.assign(rec, { running: true, lastRunAt: at, missedCount, pid: null, pidStart: null });
        return true;
      });
    },
    // Uses up an occurrence that is not to be run (a refused entry).
    skip(id) {
      update(id, (rec) => {
        rec.scheduledFrom = iso();
      });
    },
    // Records which process runs the job (the job's own pid for a command, the caller's for work done in process).
    setPid(id, pid) {
      update(id, (rec) => {
        rec.pid = pid || null;
        rec.pidStart = pid ? startOf(pid) : null;
      });
    },
    markFinished(id, { ok, error } = {}) {
      update(id, (rec) => {
        Object.assign(rec, { running: false, pid: null, pidStart: null, lastFinishedAt: iso() });
        if (ok) Object.assign(rec, { lastResult: 'ok', lastError: null, consecutiveFailures: 0 });
        else fail(rec, error);
      });
    },
    // What the scheduler worked out for display: when it is next due, or why that cannot be worked out.
    setSchedule(id, { nextDueAt = null, configError = null } = {}) {
      update(id, (rec) => {
        rec.nextDueAt = nextDueAt === null ? null : new Date(nextDueAt).toISOString();
        rec.configError = configError;
      });
    },
  };
}

module.exports = { createLedger, defaultLedgerPath, processStart, INTERRUPTED, MAX_ERROR_CHARS };
