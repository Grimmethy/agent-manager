'use strict';

// Stall-based runner for git child processes.
// A child is killed only after it has produced no stdout/stderr for stallMs.
// The deadline is a one-shot timer that is re-armed from the child's own data
// events. No interval timer is used, so nothing wakes up while the child is quiet.

const { spawn } = require('node:child_process');

const STALL_MESSAGE_PREFIX = 'git stalled: no output for';
const SIGKILL_GRACE_MS = 2000;

function assertPositiveNumber(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a finite number greater than 0 (got ${String(value)})`);
  }
}

function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The process group is already gone (ESRCH); nothing left to signal.
  }
}

// Resolves with { stalled, killedBy, code, signal, stdout, stderr, message }.
// killedBy is 'stall', 'wall' or null. Rejects with the spawn error (e.g. ENOENT).
// Rejects with a TypeError, without spawning, when a limit is not a positive number.
async function runGitWithStall(args, opts = {}) {
  assertPositiveNumber('stallMs', opts.stallMs);
  const silent = opts.silent === true;
  if (silent) assertPositiveNumber('silentWallMs', opts.silentWallMs);

  // Injection points (test doubles): opts.spawn replaces child_process.spawn and
  // opts.kill(pid, signal) replaces the process-group signal. Callers that pass neither are unchanged.
  const spawnFn = opts.spawn || spawn;
  const sendSignal = (child, signal) => (opts.kill
    ? opts.kill(child.pid, signal)
    : signalGroup(child, signal));

  return new Promise((resolve, reject) => {
    // detached: the child leads its own process group, so a kill also reaches grandchildren
    const child = spawnFn('git', args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let stallTimer = null;
    let wallTimer = null;
    let graceTimer = null;

    const clearDeadlines = () => {
      clearTimeout(stallTimer);
      clearTimeout(wallTimer);
    };

    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearDeadlines();
      resolve(result);
    };

    const terminate = (killedBy) => {
      if (settled) return;
      sendSignal(child, 'SIGTERM');
      // A child that ignores SIGTERM is force-killed after a short grace period.
      graceTimer = setTimeout(() => sendSignal(child, 'SIGKILL'), SIGKILL_GRACE_MS);
      const message = killedBy === 'stall'
        ? `${STALL_MESSAGE_PREFIX} ${opts.stallMs} ms; git was killed`
        : `git ran past silentWallMs (${opts.silentWallMs} ms); git was killed`;
      settle({ stalled: killedBy === 'stall', killedBy, code: null, signal: 'SIGTERM', stdout, stderr, message });
    };

    // Re-armed only from child output, so the deadline measures quiet time.
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => terminate('stall'), opts.stallMs);
    };

    // A spawn failure (e.g. ENOENT) rejects. Timers are cleared.
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearDeadlines();
      clearTimeout(graceTimer);
      reject(err);
    });
    child.on('exit', () => clearTimeout(graceTimer));
    child.on('close', (code, signal) => {
      settle({ stalled: false, killedBy: null, code, signal, stdout, stderr, message: null });
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (!settled) armStall();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (!settled) armStall();
    });

    armStall();
    if (silent) {
      wallTimer = setTimeout(() => terminate('wall'), opts.silentWallMs);
    }
  });
}

module.exports = { runGitWithStall, STALL_MESSAGE_PREFIX };
