'use strict';

// verdict-hold-guard.js: decides whether a branch verdict write may overwrite the record already stored for the same sha.
//
// Source kinds come from python/dashboard/branch_verdicts.py (SOURCES and HUMAN_SOURCES):
//   * person (human) sources: 'chat', 'manual'. A record from one of these is a person hold.
//   * automatic sources: 'deterministic', 'worker'. An automatic write must never overwrite a person hold.
//
//   decideVerdictWrite(existing, incoming)
//     -> { write: false, keep: existing, reason: 'hold-standing' }     existing is a person hold on the same sha, incoming is automatic
//     -> { write: false, keep: existing, reason: 'malformed-existing' } existing is malformed, incoming is automatic
//     -> { write: true }                                             otherwise (including null/undefined existing)
//   isHeldForHead(entry) -> true only for a well-formed person hold.
//
// Pure: no I/O and no requires. It never throws on bad input.

const HUMAN_SOURCES = new Set(['chat', 'manual']);
const AUTOMATIC_SOURCES = new Set(['deterministic', 'worker']);
const KNOWN_SOURCES = new Set(['deterministic', 'chat', 'manual', 'worker']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMalformed(record) {
  if (!isObject(record)) return true;
  if (typeof record.verdict !== 'string' || record.verdict === '') return true;
  if (!KNOWN_SOURCES.has(record.source)) return true;
  return false;
}

function isAutomaticWrite(incoming) {
  return isObject(incoming) && AUTOMATIC_SOURCES.has(incoming.source);
}

function isPersonHold(record) {
  return !isMalformed(record) && HUMAN_SOURCES.has(record.source);
}

function isHeldForHead(entry) {
  return isPersonHold(entry);
}

function decideVerdictWrite(existing, incoming) {
  if (existing === null || existing === undefined) return { write: true };
  if (!isAutomaticWrite(incoming)) return { write: true };

  // Both records carry a sha: a different sha is a different commit, so nothing is standing on it.
  if (isObject(existing) && existing.sha != null && isObject(incoming) && incoming.sha != null && existing.sha !== incoming.sha) {
    return { write: true };
  }

  if (isMalformed(existing)) return { write: false, keep: existing, reason: 'malformed-existing' };
  if (isPersonHold(existing)) return { write: false, keep: existing, reason: 'hold-standing' };
  return { write: true };
}

module.exports = { decideVerdictWrite, isHeldForHead };
