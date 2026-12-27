'use strict';
// Closed taxonomy of pipeline failures, adapted from anomalyco-opencode
// packages/protocol/src/errors.ts. Each error class has a FIXED kind and a
// FIXED retry decision, the pipeline equivalent of an HTTP status. Each class
// also carries a typed context field (resource / service / sessionID /
// requestID).
//
// Why this exists: a local-model outage or rate limit (transient) used to be
// indistinguishable from a content rejection (permanent). That is the
// confusion behind the "draft call failed 5 times" history. Only
// ServiceUnavailableError leads to a requeue. Every other kind fails the
// attempt permanently.

const KINDS = Object.freeze(['not-found', 'conflict', 'invalid-request', 'service-unavailable']);

// kind -> retry decision. This is closed and fixed: callers cannot override it.
const DECISIONS = Object.freeze({
  'not-found': 'fail',
  'conflict': 'fail',
  'invalid-request': 'fail',
  'service-unavailable': 'requeue',
});

class PipelineError extends Error {
  constructor(kind, message, context) {
    super(message || kind);
    this.name = this.constructor.name;
    this.kind = kind;
    this.context = Object.freeze({ ...(context || {}) });
  }
  get retryable() { return DECISIONS[this.kind] === 'requeue'; }
}

class NotFoundError extends PipelineError {
  constructor(context = {}, message) { super('not-found', message || `not found: ${context.resource || 'resource'}`, { resource: context.resource }); }
}
class ConflictError extends PipelineError {
  constructor(context = {}, message) { super('conflict', message || `conflict: ${context.resource || 'resource'}`, { resource: context.resource }); }
}
class InvalidRequestError extends PipelineError {
  constructor(context = {}, message) { super('invalid-request', message || `invalid request${context.requestID ? ' ' + context.requestID : ''}`, { requestID: context.requestID }); }
}
class ServiceUnavailableError extends PipelineError {
  constructor(context = {}, message) { super('service-unavailable', message || `service unavailable: ${context.service || 'service'}`, { service: context.service, sessionID: context.sessionID }); }
}

// Map an error (or a plain {kind} object) to 'requeue' | 'fail'. The decision
// depends ONLY on the kind. A caller-supplied `retryable` flag is ignored, so
// the status stays fixed per kind. An unknown or missing kind returns 'fail'.
function retryDecision(err) {
  const kind = err && typeof err === 'object' ? err.kind : undefined;
  return Object.prototype.hasOwnProperty.call(DECISIONS, kind) ? DECISIONS[kind] : 'fail';
}

function statusFrom(message) {
  const m = /\bHTTP (\d{3})\b/.exec(message);
  return m ? Number(m[1]) : null;
}

// Classify a raw failure from a local-model call into the taxonomy. Only an
// explicit 4xx client status is permanent: 400/422 -> invalid-request,
// 404 -> not-found, 409 -> conflict. Everything else is treated as the model
// service being unavailable (transient): 429, 5xx, timeouts, connection
// refused/reset, or an unexplained thrown error.
function fromLocalModelFailure(err, context = {}) {
  if (err instanceof PipelineError) return err;
  const message = String((err && err.message) || err || 'local model failure');
  const status = statusFrom(message);
  if (status === 400 || status === 422) return new InvalidRequestError({ requestID: context.requestID }, message);
  if (status === 404) return new NotFoundError({ resource: context.resource || context.service }, message);
  if (status === 409) return new ConflictError({ resource: context.resource }, message);
  return new ServiceUnavailableError({ service: context.service || 'local-model', sessionID: context.sessionID }, message);
}

module.exports = {
  KINDS,
  PipelineError,
  NotFoundError,
  ConflictError,
  InvalidRequestError,
  ServiceUnavailableError,
  retryDecision,
  fromLocalModelFailure,
};
