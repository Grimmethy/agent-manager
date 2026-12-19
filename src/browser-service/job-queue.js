'use strict';
const { EventEmitter } = require('events');

const MAY_PRESS = new Set(['send', 'submit']);

/** Throws if the job does not match the browser-service job shape. */
function validateJob(job) {
  if (job === null || typeof job !== 'object') throw new Error('job must be an object');
  if (typeof job.jobId !== 'string' || job.jobId.length === 0) throw new Error('jobId must be a non-empty string');
  if (typeof job.profile !== 'string') throw new Error('profile must be a string');
  if (!Array.isArray(job.allowedUrls) || !job.allowedUrls.every((u) => typeof u === 'string')) throw new Error('allowedUrls must be an array of strings');
  if (!Array.isArray(job.mayPress)) throw new Error('mayPress must be an array');
  for (const action of job.mayPress) {
    if (!MAY_PRESS.has(action)) throw new Error('mayPress entry not allowed: ' + String(action));
  }
  if (!Array.isArray(job.steps)) throw new Error('steps must be an array');
}

/**
 * In-memory FIFO with a single lease slot. No timers: every transition
 * is driven by a call to submit, acquire or release.
 *
 * Events (emitted on the returned `events` EventEmitter, one per queue instance):
 *   'queued'   payload: the job object
 *   'leased'   payload: the job object now holding the lease
 *   'released' payload: the jobId that released the lease
 *
 * submit(job) returns the 1-based queue position of the job at enqueue time.
 * acquire() returns the leased job, or null if a lease is held or the queue is empty.
 * release(jobId) returns true only if jobId is the current holder; it then grants
 * the next waiting job (emitting 'leased'). Returns false and emits nothing otherwise.
 *
 * @returns {{submit: Function, acquire: Function, release: Function, events: EventEmitter}}
 */
function createJobQueue() {
  const waiting = [];
  const ids = new Set();
  let holder = null;
  const events = new EventEmitter();

  function grantNext() {
    if (holder !== null || waiting.length === 0) return null;
    holder = waiting.shift();
    events.emit('leased', holder);
    return holder;
  }

  function submit(job) {
    validateJob(job);
    if (ids.has(job.jobId)) throw new Error('duplicate jobId: ' + job.jobId);
    waiting.push(job);
    ids.add(job.jobId);
    events.emit('queued', job);
    return waiting.length;
  }

  function acquire() {
    return grantNext();
  }

  function release(jobId) {
    if (holder === null || holder.jobId !== jobId) return false;
    holder = null;
    ids.delete(jobId);
    events.emit('released', jobId);
    grantNext();
    return true;
  }

  return { submit, acquire, release, events };
}

module.exports = { createJobQueue };
