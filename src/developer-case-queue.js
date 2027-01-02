'use strict';

// Developer-case queue (step 3 of 8 of the developer-case chain). In memory only: no I/O, no model call, no timers, no directory scan, no history re-read.
// enqueue(caseInput) routes one case. claimNext() hands the next claimable developer case to a free lane; release(claim) frees that lane when its work ends.
// Developer cases are claimed before new drafts, so the caller asks claimNext() first and drafts only when it returns null.
// A feature-developer case is keyed per task (taskId|causeClass|attempt) and gated per featureId: one active case per feature.
// A general-developer case is keyed by the shared fault causeClass|module: it opens once, and later matches link to that case.
// A case with no free developer stays in pending and is never dropped. Design-gap cases are not claimed here.

const LEVEL_FEATURE = 'feature-developer';
const LEVEL_GENERAL = 'general-developer';
const LEVEL_DESIGN_GAP = 'design-gap';
const LEVELS = [LEVEL_FEATURE, LEVEL_GENERAL, LEVEL_DESIGN_GAP];

function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`developer case: ${name} must be a non-empty string`);
  }
}

function validate(caseInput) {
  if (!caseInput || typeof caseInput !== 'object') {
    throw new TypeError('developer case: caseInput must be an object');
  }
  requireText(caseInput.taskId, 'taskId');
  requireText(caseInput.causeClass, 'causeClass');
  if (!LEVELS.includes(caseInput.level)) {
    throw new TypeError(`developer case: unknown level ${String(caseInput.level)}`);
  }
  if (caseInput.level === LEVEL_FEATURE) requireText(caseInput.featureId, 'featureId');
  if (caseInput.level === LEVEL_GENERAL) requireText(caseInput.module, 'module');
}

// Same shape as caseKey in src/developer-case-route.js. The shared-fault key below is a different shape.
function taskKey(c) {
  return `${c.taskId}|${c.causeClass}|${c.attempt}`;
}

function sharedKey(c) {
  return `${c.causeClass}|${c.module}`;
}

function createDeveloperCaseQueue() {
  let seq = 0;
  const pending = [];
  const active = new Map();
  const featureActive = new Set();
  let generalActive = false;
  const sharedFaults = new Map();
  const links = [];

  function makeRecord(caseInput) {
    seq += 1;
    return { id: `dc-${seq}`, key: taskKey(caseInput), level: caseInput.level, caseInput };
  }

  function enqueue(caseInput) {
    validate(caseInput);
    if (caseInput.level === LEVEL_GENERAL) {
      const key = sharedKey(caseInput);
      const open = sharedFaults.get(key);
      if (open) {
        links.push({ linkedKey: taskKey(caseInput), into: open.id, key });
        return { status: 'linked', into: open.id, key };
      }
      const record = makeRecord(caseInput);
      sharedFaults.set(key, { id: record.id });
      pending.push(record);
      return { status: 'queued', id: record.id, key };
    }
    const record = makeRecord(caseInput);
    pending.push(record);
    return { status: 'queued', id: record.id, key: record.key };
  }

  function claimOf(rec) {
    active.set(rec.id, rec);
    return { id: rec.id, key: rec.key, level: rec.level, caseInput: rec.caseInput };
  }

  function claimNext() {
    for (let i = 0; i < pending.length; i += 1) {
      const rec = pending[i];
      if (rec.level === LEVEL_FEATURE && !featureActive.has(rec.caseInput.featureId)) {
        pending.splice(i, 1);
        featureActive.add(rec.caseInput.featureId);
        return claimOf(rec);
      }
      if (rec.level === LEVEL_GENERAL && !generalActive) {
        pending.splice(i, 1);
        generalActive = true;
        return claimOf(rec);
      }
    }
    return null;
  }

  function release(claim) {
    if (!claim || !active.delete(claim.id)) return false;
    if (claim.level === LEVEL_FEATURE) featureActive.delete(claim.caseInput.featureId);
    if (claim.level === LEVEL_GENERAL) generalActive = false;
    return true;
  }

  function stats() {
    return {
      pending: pending.length,
      active: active.size,
      linkedCount: links.length,
      links: links.map((l) => ({ ...l })),
    };
  }

  return { enqueue, claimNext, release, stats };
}

module.exports = { createDeveloperCaseQueue };
