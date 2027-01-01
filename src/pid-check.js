'use strict';

// Process liveness probe: true when a process with this pid exists on this machine. process.kill(pid, 0) sends no signal, it only checks.
// A missing, non-numeric, non-integer, zero or negative pid is never alive. EPERM (the process exists but is not ours) counts as alive.

function isPidAlive(pid) {
  if (pid == null) return false;
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0 || n !== Math.floor(n)) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

const fs = require('fs');

// Clock ticks per second, used to turn the start ticks in /proc/<pid>/stat into seconds. Linux USER_HZ is 100 on mainstream builds.
const CLK_TCK = 100;

function defaultReadStat(pid) {
  const text = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
  // Fields after the (comm) name. starttime is field 22, which is index 19 here (field 3 is index 0).
  const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { startTicks: Number(rest[19]) };
}

function defaultReadCmdline(pid) {
  return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split(String.fromCharCode(0)).join(' ');
}

function defaultReadBootTime() {
  const line = fs.readFileSync('/proc/stat', 'utf8').split(String.fromCharCode(10)).find((l) => l.startsWith('btime '));
  return line ? Number(line.slice(6)) : null;
}

const defaultReader = { readStat: defaultReadStat, readCmdline: defaultReadCmdline, readBootTime: defaultReadBootTime };

// Milliseconds for a heartbeat or start value (number of ms, or a date string). null when not readable.
function toMs(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

// Returns 'alive', 'gone' or 'unknown' for a lane's recorded owner process.
// The owner pid is daemonPid when present, else pid. A process that started after lastHeartbeat was reused by another program, so it is 'gone'.
// When the start time cannot be read, the command line decides. Anything unreadable is 'unknown'. This never signals a process.
function checkLaneOwner(opts, reader) {
  const o = opts || {};
  const r = reader || defaultReader;
  const ownerPid = o.daemonPid != null ? o.daemonPid : o.pid;
  const n = Number(ownerPid);
  if (ownerPid == null || !Number.isInteger(n) || n <= 0) return 'unknown';

  let stat = null;
  try {
    stat = r.readStat(n);
  } catch (e) {
    // No /proc entry at all means the process has exited.
    if (e && e.code === 'ENOENT') return 'gone';
    stat = null;
  }

  let startMs = null;
  if (stat && Number.isFinite(Number(stat.startTicks))) {
    try {
      const bootRaw = r.readBootTime();
      if (bootRaw != null && Number.isFinite(Number(bootRaw))) {
        startMs = (Number(bootRaw) + Number(stat.startTicks) / CLK_TCK) * 1000;
      }
    } catch (e) {
      startMs = null;
    }
  }

  if (startMs != null) {
    const ref = toMs(o.lastHeartbeat) != null ? toMs(o.lastHeartbeat) : toMs(o.startedAt);
    if (ref == null) return 'unknown';
    return startMs > ref ? 'gone' : 'alive';
  }

  let cmd;
  try {
    cmd = r.readCmdline(n);
  } catch (e) {
    if (e && e.code === 'ENOENT') return 'gone';
    return 'unknown';
  }
  if (typeof cmd !== 'string') return 'unknown';
  const hit = (o.laneScript && cmd.includes(String(o.laneScript))) || (o.laneId && cmd.includes(String(o.laneId)));
  return hit ? 'alive' : 'gone';
}

module.exports = { isPidAlive, checkLaneOwner };
