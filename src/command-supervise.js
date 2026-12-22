'use strict';

// Runs ONE run_bash command of a drafting or escalation pass and ends it only when it is stuck, never for the time it takes (task ...1797925148584; the approach of
// the merge checker's trial supervisor, agent-manager-pipeline-ops src/trial-supervise.js and src/progress-watch.js). The chat keeps its fixed limit.
//   node command-supervise.js <window ms> -- <command> [args...]
// Stuck means: across one whole window the command wrote no output AND it and everything it started moved no I/O (processor time is not progress). The window is
// how often the question is asked, not a limit on the run. It signals only the child it started itself. An ended run exits 124 and says STUCK on stderr; otherwise the
// command's own status and output pass through.

const childProcess = require('node:child_process');
const fs = require('node:fs');

const STUCK = 'command-supervise: ended as stuck: no output and no I/O across one window';
const ENDED_STATUS = 124;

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

function supervise({ command, args, windowMs, out = process.stdout, err = process.stderr, spawn = childProcess.spawn, read = readProgress, timers = { set: setTimeout, clear: clearTimeout } }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let bytes = 0;
    let last = null;
    let stuck = false;
    let timer = null;
    for (const [from, to] of [[child.stdout, out], [child.stderr, err]]) from.on('data', (d) => { bytes += d.length; to.write(d); });
    // poll-ok: no event says "this process stopped progressing"; one reading per window, only while this one child runs.
    const arm = () => {
      timer = timers.set(() => {
        const now = `${bytes}|${read(child.pid)}`;
        if (now === last) { stuck = true; child.kill('SIGKILL'); return; }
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

module.exports = { supervise, readProgress, ioCounters, STUCK, ENDED_STATUS };
