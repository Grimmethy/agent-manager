'use strict';

// Pure classifier for blocked tasks that need a human to provision an external resource.
// No I/O, no timers: callers invoke these synchronously.

const BLOCK_PHRASE = 'needs a human to provision the resource first';
const UNKNOWN_RESOURCE = 'unknown';
const UNASSIGNED_OWNER = 'unassigned';
// Operations that must never run locally even when config has no mapping for them.
const ALWAYS_EXTERNAL_KEYS = new Set(['create-remote-repo']);
const OP_KEY_RE = /external-state operation \(([^)]+)\)/;

function lookupEntry(config, key) {
  const resources = config && config.resources;
  if (!resources || typeof key !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(resources, key)) return null;
  return resources[key] || null;
}

function describe(config, key) {
  const entry = lookupEntry(config, key);
  return {
    kind: 'needs-provision',
    resource: (entry && entry.resource) || UNKNOWN_RESOURCE,
    owner: (entry && entry.owner) || UNASSIGNED_OWNER,
  };
}

function classifyExternalBlock(reasonText, config) {
  if (typeof reasonText !== 'string' || !reasonText.includes(BLOCK_PHRASE)) return null;
  const m = OP_KEY_RE.exec(reasonText);
  return describe(config, m ? m[1] : undefined);
}

function opKey(op) {
  if (typeof op === 'string') return op;
  if (op && typeof op === 'object') return op.key ?? op.operation;
  return undefined;
}

function classifyPlannedOps(ops, config) {
  for (const op of Array.isArray(ops) ? ops : []) {
    const key = opKey(op);
    if (typeof key !== 'string') continue;
    if (lookupEntry(config, key) || ALWAYS_EXTERNAL_KEYS.has(key)) return describe(config, key);
  }
  return 'local';
}

function retryGuidanceFor(record) {
  const resource = (record && record.resource) || UNKNOWN_RESOURCE;
  const owner = (record && record.owner) || UNASSIGNED_OWNER;
  if (owner === UNASSIGNED_OWNER) {
    return `Review needed: no owner is assigned for \`${resource}\`. Set an owner for it in the external-resource config, then re-queue this task for review.`;
  }
  return `\`${resource}\` must be provisioned by \`${owner}\` before this task can be retried. Once it exists, re-queue this task for review.`;
}

module.exports = {
  classifyExternalBlock,
  classifyPlannedOps,
  retryGuidanceFor,
};
