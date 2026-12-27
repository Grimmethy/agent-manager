'use strict';

// Shared builder for the X-AM-* usage-attribution headers every model call sends so the
// cloud-providers gateway can stamp its spend-ledger rows with who made the call
// (FF-1/1b). Pure: no I/O, no timers -- the stamp is made at the moment of each call.
//
// Consumer values are a closed form:
//   lane:<laneName> | review | loop:<name> | terminal | chat | other:<name>

const FIXED_KINDS = new Set(['review', 'terminal', 'chat']);
const NAMED_KINDS = new Set(['lane', 'loop', 'other']);
const CONSUMER_RE = /^(?:review|terminal|chat|(?:lane|loop|other):[^\s:,;]+)$/;

function cleanName(name) {
  const s = String(name == null ? '' : name).trim().replace(/[\s:,;]+/g, '-');
  return s || 'unknown';
}

// Build a consumer string from a kind (+ name for lane/loop/other). Throws on an
// unknown kind so the set stays closed.
function consumerFor(kind, name) {
  if (FIXED_KINDS.has(kind)) return kind;
  if (NAMED_KINDS.has(kind)) return `${kind}:${cleanName(name)}`;
  throw new Error(`usage-headers: unknown consumer kind "${kind}"`);
}

function isValidConsumer(consumer) {
  return typeof consumer === 'string' && CONSUMER_RE.test(consumer);
}

// Best-effort consumer when the caller did not name one: the chat/review sources map to
// their fixed forms, a worker lane process (AGENT_MANAGER_INSTANCE_ID set) is lane:<id>,
// anything else is other:<source>.
function inferConsumer({ source, env = process.env } = {}) {
  const src = source ? String(source) : '';
  if (src === 'chat') return 'chat';
  if (src === 'review' || src.startsWith('review-') || src.startsWith('review_')) return 'review';
  const lane = env && env.AGENT_MANAGER_INSTANCE_ID;
  if (lane) return consumerFor('lane', lane);
  return consumerFor('other', src || 'unknown');
}

// Returns { 'X-AM-Consumer', 'X-AM-Task-Class'?, 'X-AM-Task-Id'? }. A task id / class that
// is absent is omitted (never the string "undefined"). A fresh object every call.
function usageHeaders({ consumer, taskId, taskClass, source, env } = {}) {
  const resolved = consumer == null || consumer === ''
    ? inferConsumer({ source, env })
    : consumer;
  if (!isValidConsumer(resolved)) {
    throw new Error(`usage-headers: consumer "${resolved}" is not one of lane:<name>, review, loop:<name>, terminal, chat, other:<name>`);
  }
  const headers = { 'X-AM-Consumer': resolved };
  if (taskClass != null && taskClass !== '') headers['X-AM-Task-Class'] = String(taskClass);
  if (taskId != null && taskId !== '') headers['X-AM-Task-Id'] = String(taskId);
  return headers;
}

module.exports = { usageHeaders, consumerFor, inferConsumer, isValidConsumer };
