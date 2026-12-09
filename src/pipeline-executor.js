'use strict';

// Pipeline executor: runs one git step for a task and records a distinct failure state.
// Network failures (network-dns / network-unreachable) are retried with bounded exponential
// backoff (max 3 retries, base 5s: 5s, 10s, 20s). When retries are exhausted the task is marked
// 'network-failed' with the classified reason, never 'blocked'. Auth, not-found and other
// failures fail immediately with no retry (state 'blocked').
// No timers or polling live here: the existing stalled-task worker calls
// reevaluateNetworkFailed() once the host resolves.

const { scheduler } = require('timers/promises');
const { classifyGitError } = require('./git-error-classifier');

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 5000;
const NETWORK_KINDS = new Set(['network-dns', 'network-unreachable']);

function backoffDelayMs(retryIndex) {
  return BASE_DELAY_MS * 2 ** retryIndex;
}

function defaultDelay(ms) {
  return scheduler.wait(ms);
}

// gitRun(args) -> Promise<{ exitCode, stderr }>. delay(ms) -> Promise<void>; both injectable.
async function runGitStep({ task, args, gitRun, delay = defaultDelay, maxRetries = MAX_RETRIES }) {
  if (!task || typeof task !== 'object') throw new Error('runGitStep: task is required');
  if (typeof gitRun !== 'function') throw new Error('runGitStep: gitRun is required');
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const res = await gitRun(args);
    task.attempts = attempts;
    if (res.exitCode === 0) {
      return { ok: true, attempts };
    }
    const { kind, message } = classifyGitError(res.stderr, res.exitCode);
    if (!NETWORK_KINDS.has(kind)) {
      task.state = 'blocked';
      task.blockedReason = message;
      return { ok: false, attempts, state: 'blocked', kind, reason: message };
    }
    task.networkReason = { kind, message };
    if (attempts > maxRetries) {
      task.state = 'network-failed';
      return { ok: false, attempts, state: 'network-failed', kind, reason: message };
    }
    await delay(backoffDelayMs(attempts - 1));
  }
}

// Called by the existing stalled-task worker. hostResolves is a boolean the worker computed.
// Returns the number of tasks moved back to 'pending'.
function reevaluateNetworkFailed(tasks, hostResolves) {
  if (!hostResolves) return 0;
  let resumed = 0;
  for (const task of tasks) {
    if (task.state !== 'network-failed') continue;
    task.state = 'pending';
    task.networkReason = null;
    resumed += 1;
  }
  return resumed;
}

module.exports = { runGitStep, reevaluateNetworkFailed, backoffDelayMs, MAX_RETRIES, BASE_DELAY_MS };
