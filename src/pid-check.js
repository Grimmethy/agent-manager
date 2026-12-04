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

module.exports = { isPidAlive };
