'use strict';

// Process liveness probe. Returns true when a process with the given PID exists, false otherwise.
// Uses process.kill(pid, 0) which does not actually signal the process -- it only checks existence.
// A negative, zero, or non-numeric PID is never alive.

function isPidAlive(pid) {
  if (pid == null) return false;
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0 || n !== Math.floor(n)) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { isPidAlive };
