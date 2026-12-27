'use strict';

// Pure, deterministic chain-step editing (no model call, no file or network I/O).
// Each chain is an array of steps: { id, title, status }, where status is one of
// STATUSES = ['queued', 'started', 'done', 'removed'].
// Every function returns { chain, reason }:
//   success -> chain is a NEW array and reason is null
//   refusal -> chain is the UNCHANGED input array and reason is a non-empty string
// Started and done steps are never changed. Removed steps are kept with status 'removed'
// and a removedReason; nothing is ever deleted from the chain.

const STATUSES = ['queued', 'started', 'done', 'removed'];

function findIndex(chain, id) {
  return chain.findIndex((step) => step && step.id === id);
}

function refuse(chain, reason) {
  return { chain, reason };
}

// Apply a patch to one queued step. Refuses started, done and removed steps.
function edit(chain, id, patch) {
  const i = findIndex(chain, id);
  if (i === -1) return refuse(chain, `unknown step ${id}`);
  const step = chain[i];
  if (step.status !== 'queued') {
    return refuse(chain, `step ${id} is ${step.status} and cannot be edited`);
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'status') && !STATUSES.includes(patch.status)) {
    return refuse(chain, `invalid status ${patch.status}`);
  }
  const next = chain.slice();
  next[i] = Object.assign({}, step, patch || {});
  return { chain: next, reason: null };
}

// Move one queued step to toIndex. Started, done and removed steps are not moved.
function reorder(chain, id, toIndex) {
  const i = findIndex(chain, id);
  if (i === -1) return refuse(chain, `unknown step ${id}`);
  const step = chain[i];
  if (step.status !== 'queued') {
    return refuse(chain, `step ${id} is ${step.status} and cannot be reordered`);
  }
  if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex > chain.length - 1) {
    return refuse(chain, `toIndex ${toIndex} is out of range 0..${chain.length - 1}`);
  }
  const next = chain.slice();
  next.splice(i, 1);
  next.splice(toIndex, 0, step);
  return { chain: next, reason: null };
}

// Mark one queued step as removed. The record is kept, never deleted.
function remove(chain, id, reason) {
  const i = findIndex(chain, id);
  if (i === -1) return refuse(chain, `unknown step ${id}`);
  const step = chain[i];
  if (step.status === 'started' || step.status === 'done') {
    return refuse(chain, `step ${id} is ${step.status} and cannot be removed`);
  }
  if (typeof reason !== 'string' || reason.trim() === '') {
    return refuse(chain, 'a non-empty removal reason is required');
  }
  const next = chain.slice();
  next[i] = Object.assign({}, step, { status: 'removed', removedReason: reason });
  return { chain: next, reason: null };
}

module.exports = { edit, reorder, remove, STATUSES };
