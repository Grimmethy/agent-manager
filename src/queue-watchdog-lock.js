'use strict';

// Cross-process lock for the queue watchdog. acquire() takes the lock by creating lockPath
// with the 'wx' flag and recording this process's pid. A lock whose recorded holder is dead
// is stale: it is removed and acquire() retries exactly once. No timers, sleeps or loops.

const fs = require('fs');

// The lock this process currently holds, recorded by the last successful acquire().
let held = null;

function removeIfPresent(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

// Returns {acquired: true} when the lock file was created here, or null when it already exists.
function tryCreate(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') return null;
    throw err;
  }
  try {
    fs.writeSync(fd, String(process.pid));
  } catch (err) {
    try { fs.closeSync(fd); } catch (closeErr) { /* already closed */ }
    removeIfPresent(lockPath);
    throw err;
  }
  fs.closeSync(fd);
  held = { lockPath, pid: process.pid };
  return { acquired: true };
}

// Returns the recorded pid, or null when the file is missing or its content is not a pid.
function readHolderPid(lockPath) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    return null;
  }
  const pid = parseInt(raw, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// process.kill(pid, 0) sends no signal. ESRCH means no such process; EPERM means it exists
// but belongs to someone else, so it is treated as alive.
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

// Takes the lock for this process. Returns {acquired: true}, or {acquired: false, holder: pid}
// where holder is the pid recorded in the lock file (null if it cannot be read).
function acquire(lockPath) {
  const first = tryCreate(lockPath);
  if (first) return first;

  const pid = readHolderPid(lockPath);
  if (pid !== null && !isAlive(pid)) {
    removeIfPresent(lockPath);
    const second = tryCreate(lockPath);
    if (second) return second;
  }
  return { acquired: false, holder: readHolderPid(lockPath) };
}

// Removes the lock only when the file still records this process's pid. Takes no arguments.
function release() {
  if (!held) return;
  const { lockPath, pid } = held;
  held = null;
  if (readHolderPid(lockPath) !== pid) return;
  removeIfPresent(lockPath);
}

module.exports = { acquire, release };
