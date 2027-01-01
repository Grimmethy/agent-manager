'use strict';

// Runs ONE run_bash command of a drafting or escalation pass and ends it only when it is stuck, never for the time it takes (task ...1797925148584; the approach of
// the merge checker's trial supervisor, agent-manager-pipeline-ops src/trial-supervise.js and src/progress-watch.js). The chat keeps its fixed limit.
//   node command-supervise.js <window ms> -- <command> [args...]
// Stuck means: across one whole window the command wrote no output AND it and everything it started moved no I/O (processor time is not progress). The window is
// how often the question is asked, not a limit on the run. It signals only the child it started itself and what that child started. An ended run exits 124 and says STUCK on stderr; otherwise the
// command's own status and output pass through.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const STUCK = 'command-supervise: ended as stuck: no output and no I/O across one window';
const ENDED_STATUS = 124;
// Bytes the tree must have written in one window to count as progress; a timer's few bytes stay under it.
const WRITE_FLOOR_BYTES = 4096;

// Window log (measurement only, 2026-12-29): one line per window so that a later rule can be picked from real runs. It never changes what is ended.
// Path: AGENT_MANAGER_SUPERVISE_LOG, else <AGENT_MANAGER_PIPELINE_DIR>/instances/command-supervise.jsonl, else no log. At the size cap the file becomes
// <file>.1 (replacing the older one), so it never holds more than about twice the cap.
const LOG_CAP_BYTES = 5 * 1024 * 1024;
const LOG_PIDS = 32;

function windowLogger(env = process.env) {
  const file = env.AGENT_MANAGER_SUPERVISE_LOG || (env.AGENT_MANAGER_PIPELINE_DIR ? path.join(env.AGENT_MANAGER_PIPELINE_DIR, 'instances', 'command-supervise.jsonl') : null);
  if (!file) return () => {};
  const cap = Number(env.AGENT_MANAGER_SUPERVISE_LOG_CAP_BYTES) > 0 ? Number(env.AGENT_MANAGER_SUPERVISE_LOG_CAP_BYTES) : LOG_CAP_BYTES;
  return (row) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try { if (fs.statSync(file).size >= cap) fs.renameSync(file, `${file}.1`); } catch { /* no file yet */ }
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    } catch { /* the log is never a reason to fail or end a command */ }
  };
}

// /proc/<pid>/io: the four counters that move when a process reads or writes.
function ioCounters(ioText) {
  const out = {};
  for (const l of String(ioText || '').split('\n')) {
    const m = /^(rchar|wchar|read_bytes|write_bytes):\s+(\d+)/.exec(l);
    if (m) out[m[1]] = Number(m[2]);
  }
  return ['rchar', 'wchar', 'read_bytes', 'write_bytes'].every((k) => k in out) ? out.rchar + out.wchar + out.read_bytes + out.write_bytes : null;
}

function childPids(pid, fsImpl) {
  let tids = [];
  try { tids = fsImpl.readdirSync(`/proc/${pid}/task`); } catch { return []; }
  const kids = [];
  for (const t of tids) {
    try { kids.push(...String(fsImpl.readFileSync(`/proc/${pid}/task/${t}/children`, 'utf8')).split(/\s+/).filter(Boolean).map(Number)); } catch { /* the thread ended between the two reads */ }
  }
  return kids;
}

// Ends everything the child started, deepest first, before the child itself: once the child is gone they are no longer found under it, and one that
// holds the output pipe keeps the run from ever closing (2026-12-30: an ended test left its runner, and the lane waited on).
function killDescendants(pid, fsImpl = fs, kill = process.kill.bind(process)) {
  const found = [];
  const walk = (p, seen) => {
    for (const k of childPids(p, fsImpl)) {
      if (!Number.isInteger(k) || k <= 1 || k === process.pid || seen.has(k)) continue;
      seen.add(k);
      walk(k, seen);
      found.push(k);
    }
  };
  if (Number.isInteger(pid) && pid > 1) walk(pid, new Set([pid]));
  for (const k of found) { try { kill(k, 'SIGKILL'); } catch { /* it ended by itself */ } }
  return found;
}

// One reading for a pid and its descendants: a string that changes whenever any of them moved I/O; null when none of them can be read. Processor time is left
// out on purpose (owner 2026-12-22, as in the merge checker): a silent command that only computes is stuck.
function readProgress(pid, fsImpl = fs, seen = new Set()) {
  if (!Number.isInteger(pid) || pid <= 1 || seen.has(pid)) return null;
  seen.add(pid);
  let io = null;
  try { io = ioCounters(fsImpl.readFileSync(`/proc/${pid}/io`, 'utf8')); } catch { io = null; }
  const parts = io === null ? [] : [String(io)];
  for (const k of childPids(pid, fsImpl)) { const r = readProgress(k, fsImpl, seen); if (r !== null) parts.push(r); }
  return parts.length ? parts.join('+') : null;
}

// One structured reading for the supervisor: which pids the tree has, which command lines they run, how many bytes it has written (wchar), and how many bytes its pipe readers have read (rchar of a
// process whose standard input is a pipe). A timer's own reads are left out: a timer that reads a few bytes is not progress. -> { pids, cmds, wrote, piped, read } or null when nothing can be read.
function readTree(pid, fsImpl = fs, seen = new Set()) {
  if (!Number.isInteger(pid) || pid <= 1 || seen.has(pid)) return null;
  seen.add(pid);
  let io = null;
  try { io = String(fsImpl.readFileSync(`/proc/${pid}/io`, 'utf8')); } catch { io = null; }
  const w = io === null ? null : /^wchar:\s+(\d+)/m.exec(io);
  const wrote = w ? Number(w[1]) : null;
  // A standard input that is a pipe (readlink starts with 'pipe:') is read by this process; its rchar moves only when another process writes into that pipe, so a
  // timer's own writes do not move it.
  let fd0 = '';
  try { fd0 = String(fsImpl.readlinkSync(`/proc/${pid}/fd/0`)); } catch { fd0 = ''; }
  const r0 = fd0.startsWith('pipe:') && io !== null ? /^rchar:\s+(\d+)/m.exec(io) : null;
  const piped = r0 ? Number(r0[1]) : 0;
  const pids = wrote === null ? [] : [pid];
  let cmd = '';
  try { cmd = String(fsImpl.readFileSync(`/proc/${pid}/cmdline`, 'utf8')); } catch { cmd = ''; }
  const cmds = cmd ? [cmd] : [];
  let total = wrote === null ? 0 : wrote;
  const rc = io === null ? null : /^rchar:\s+(\d+)/m.exec(io);
  let readTotal = rc ? Number(rc[1]) : 0;
  let pipedTotal = piped;
  for (const k of childPids(pid, fsImpl)) { const r = readTree(k, fsImpl, seen); if (r !== null) { pids.push(...r.pids); cmds.push(...r.cmds); total += r.wrote; pipedTotal += r.piped; readTotal += r.read || 0; } }
  return pids.length ? { pids, cmds, wrote: total, piped: pipedTotal, read: readTotal } : null;
}

// Did this window advance? Printed output, a command line this run has not had before, a pipe reader that read more bytes, or at least WRITE_FLOOR_BYTES written since the last window.
// A new process id is not enough where the command lines are known: a loop that only sleeps starts a new one every window (2026-12-30: 89 windows, never ended).
// A few bytes moved by a process's own timer is not progress.
function advanced(last, now) {
  if (last === null) return true;
  if (now.bytes !== last.bytes) return true;
  if (now.fresh === undefined ? now.pids !== last.pids : now.fresh) return true;
  if (now.piped > last.piped) return true;
  return now.wrote - last.wrote >= WRITE_FLOOR_BYTES;
}

function supervise({ command, args, windowMs, out = process.stdout, err = process.stderr, spawn = childProcess.spawn, read = readTree, timers = { set: setTimeout, clear: clearTimeout }, log = windowLogger(),
  // Only a child this file really started has its tree ended: a stand-in's made-up pid may belong to someone else.
  endDescendants = spawn === childProcess.spawn ? killDescendants : () => {} }) {
  read = read || readTree;
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let bytes = 0;
    let last = null;
    let stuck = false;
    let timer = null;
    let windows = 0;
    const seenCmds = new Set();
    const what = String((args || [])[(args || []).length - 1] || command).slice(0, 160);
    for (const [from, to] of [[child.stdout, out], [child.stderr, err]]) from.on('data', (d) => { bytes += d.length; to.write(d); });
    // poll-ok: no event says "this process stopped progressing"; one reading per window, only while this one child runs.
    const arm = () => {
      timer = timers.set(() => {
        const r = read(child.pid);
        const now = { bytes, pids: r ? [...r.pids].sort((a, b) => a - b).join(',') : '', wrote: r ? r.wrote : 0, piped: r ? r.piped || 0 : 0 };
        if (r && r.cmds && r.cmds.length) {
          now.fresh = r.cmds.some((c) => !seenCmds.has(c));
          for (const c of r.cmds) seenCmds.add(c);
        }
        const ended = last !== null && !advanced(last, now);
        windows += 1;
        const pids = r ? r.pids : [];
        try { log({ at: new Date().toISOString(), run: child.pid, window: windows, windowMs, pids: pids.slice(0, LOG_PIDS), pidCount: pids.length, printed: bytes, written: now.wrote, piped: now.piped, read: r ? r.read || 0 : 0, ended, command: what }); } catch { /* measurement only */ }
        if (ended) {
          stuck = true;
          endDescendants(child.pid);
          child.kill('SIGKILL');
          // A process that had already left the tree may still hold a pipe: stop listening, so the run closes all the same.
          for (const s of [child.stdout, child.stderr]) if (s && s.destroy) s.destroy();
          return;
        }
        last = now;
        arm();
      }, windowMs);
    };
    arm();
    const done = (status) => {
      timers.clear(timer);
      if (stuck) err.write(`\n${STUCK} (${Math.round(windowMs / 1000)} s)\n`);
      resolve(stuck ? ENDED_STATUS : status);
    };
    child.on('error', (e) => { err.write(`command-supervise: ${command} could not start: ${e.message}\n`); done(127); });
    child.on('close', (code) => done(typeof code === 'number' ? code : 1));
  });
}

if (require.main === module) {
  const [windowMs, sep, command, ...args] = process.argv.slice(2);
  if (sep !== '--' || !command || !(Number(windowMs) > 0)) {
    process.stderr.write('usage: command-supervise.js <window ms> -- <command> [args...]\n');
    process.exitCode = 2;
  } else {
    supervise({ command, args, windowMs: Number(windowMs) }).then((status) => { process.exitCode = status; });
  }
}

module.exports = { killDescendants, windowLogger, supervise, readProgress, readTree, WRITE_FLOOR_BYTES, ioCounters, STUCK, ENDED_STATUS };
