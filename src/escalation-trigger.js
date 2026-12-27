'use strict';

// Event-based escalation trigger (step 2 of 3 of the escalation chain).
//
// Nothing here polls. The trigger wakes only when a caller notifies a change or when a one-shot timer it armed fires.
// createEscalationTrigger(options) returns an EventEmitter that emits these events:
//
//   'task-state-change'  emitted synchronously by notifyTaskStateChange and notifyFileChange:
//                          { kind: 'state', taskId, from, to }   a task state transition
//                          { kind: 'file-change', path }          a file-change notice (the caller supplies the path)
//   'retry'              { taskId, attempt }  when a one-shot retry timer armed by requestRetry fires
//   'deadline'           { taskId, at }       once, when a one-shot deadline timer armed by scheduleDeadline fires
//
// Methods:
//   notifyTaskStateChange(taskId, from, to)  emit a state transition
//   notifyFileChange(path)                   emit a file-change notice (this module does no file I/O)
//   requestRetry(taskId)                     arm one retry timer for the task unless one is pending -> boolean. When all retries are used it returns false and runs onFailure once for the task (never from a retry event).
//   scheduleDeadline(taskId, atMs)           arm a deadline for the task, replacing an earlier one -> boolean
//   cancelDeadline(taskId)                   cancel the task's deadline -> boolean
//   dispose()                                clear every pending timer and listener; safe to call twice
//
// Options (checked when the trigger is created; bad values throw):
//   retryLimit     positive integer: retries allowed per task.
//   retryDelayMs   non-negative finite number: delay before each retry timer fires.
//   onFailure      optional function(taskId, retryLimit). Runs once per task, when requestRetry is asked for a task whose retries are all used.
//   now            optional clock, default Date.now.
//   timers         optional { setTimeout, clearTimeout }, default the global ones.
//
// Delays above 2147483647 ms are rejected, because Node would fire them early.

const { EventEmitter } = require('events');

const MAX_DELAY_MS = 2147483647;

function createEscalationTrigger(options = {}) {
  const retryLimit = options.retryLimit;
  const retryDelayMs = options.retryDelayMs;
  if (!Number.isInteger(retryLimit) || retryLimit < 1) throw new RangeError('retryLimit must be a positive integer');
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) throw new RangeError('retryDelayMs must be a non-negative finite number');
  const onFailure = typeof options.onFailure === 'function' ? options.onFailure : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const timers = options.timers || { setTimeout, clearTimeout };

  const emitter = new EventEmitter();
  const attempts = new Map(); // taskId -> retries fired so far
  const pendingRetries = new Map(); // taskId -> timer handle
  const deadlines = new Map(); // taskId -> timer handle
  const failedTasks = new Set(); // tasks whose onFailure already ran
  let disposed = false;

  function notifyTaskStateChange(taskId, from, to) {
    emitter.emit('task-state-change', { kind: 'state', taskId, from, to });
  }

  function notifyFileChange(filePath) {
    emitter.emit('task-state-change', { kind: 'file-change', path: filePath });
  }

  function requestRetry(taskId) {
    if (disposed) return false;
    if (pendingRetries.has(taskId)) return false;
    if ((attempts.get(taskId) || 0) >= retryLimit) {
      // All retries are used: onFailure runs once for the task, however often it is asked again.
      if (!failedTasks.has(taskId)) {
        failedTasks.add(taskId);
        onFailure(taskId, retryLimit);
      }
      return false;
    }
    const handle = timers.setTimeout(() => {
      pendingRetries.delete(taskId);
      const attempt = (attempts.get(taskId) || 0) + 1;
      attempts.set(taskId, attempt);
      emitter.emit('retry', { taskId, attempt });
    }, retryDelayMs);
    pendingRetries.set(taskId, handle);
    return true;
  }

  function cancelDeadline(taskId) {
    if (!deadlines.has(taskId)) return false;
    timers.clearTimeout(deadlines.get(taskId));
    deadlines.delete(taskId);
    return true;
  }

  function scheduleDeadline(taskId, atMs) {
    if (!Number.isFinite(atMs)) throw new RangeError('atMs must be a finite number');
    const delay = Math.max(0, atMs - now());
    if (delay > MAX_DELAY_MS) throw new RangeError(`deadline is more than ${MAX_DELAY_MS} ms away`);
    if (disposed) return false;
    cancelDeadline(taskId);
    const handle = timers.setTimeout(() => {
      deadlines.delete(taskId);
      emitter.emit('deadline', { taskId, at: atMs });
    }, delay);
    if (handle && typeof handle.unref === 'function') handle.unref();
    deadlines.set(taskId, handle);
    return true;
  }

  function dispose() {
    disposed = true;
    for (const handle of pendingRetries.values()) timers.clearTimeout(handle);
    for (const handle of deadlines.values()) timers.clearTimeout(handle);
    pendingRetries.clear();
    deadlines.clear();
    attempts.clear();
    failedTasks.clear();
    emitter.removeAllListeners();
  }

  return Object.assign(emitter, {
    notifyTaskStateChange,
    notifyFileChange,
    requestRetry,
    scheduleDeadline,
    cancelDeadline,
    dispose,
  });
}

module.exports = { createEscalationTrigger, MAX_DELAY_MS };
