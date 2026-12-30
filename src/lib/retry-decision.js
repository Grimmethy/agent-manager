'use strict';

// Retry decision ladder. Pure: it decides and writes nothing. The caller passes
// in a presence result from presenceCheck, the goal patterns already matched in
// the repo, an optional plan directory default, the edit count and the blockers.
// Returns { outcome, resolution?, escalation? }.

const { buildEscalation } = require('./escalation-record.js');

const PRESENCE_STATUSES = ['already-present', 'moved', 'partial', 'multi', 'absent', 'unknown'];

const ESCALATION_DECISION = "Choose where the retried task's targets should land.";

function nonEmptyStrings(list) {
  return Array.isArray(list) ? list.filter((s) => typeof s === 'string' && s !== '') : [];
}

function decideRetry({ presence, goalPatterns, planDirectory, editCount, blockers } = {}) {
  if (!presence || typeof presence !== 'object' || !PRESENCE_STATUSES.includes(presence.status)) {
    throw new TypeError('presence must be a presenceCheck result with a known status');
  }
  if (goalPatterns !== undefined && !Array.isArray(goalPatterns)) {
    throw new TypeError('goalPatterns must be an array when given');
  }
  if (planDirectory !== undefined && (typeof planDirectory !== 'string' || planDirectory === '')) {
    throw new TypeError('planDirectory must be a non-empty string when given');
  }
  if (!Number.isInteger(editCount) || editCount < 0) {
    throw new TypeError('editCount must be a non-negative integer');
  }
  if (blockers !== undefined && !Array.isArray(blockers)) {
    throw new TypeError('blockers must be an array when given');
  }

  const presenceEvidence = nonEmptyStrings(presence.evidence);

  if (presence.status === 'already-present') {
    return { outcome: 'already-present' };
  }

  if (presence.status === 'moved') {
    return {
      outcome: 'resolved',
      resolution: { evidence: presenceEvidence.length ? presenceEvidence : ['presence:moved'] },
    };
  }

  const hits = nonEmptyStrings(goalPatterns);
  if (hits.length > 0) {
    return { outcome: 'resolved', resolution: { evidence: hits } };
  }

  if (planDirectory) {
    return { outcome: 'resolved', resolution: { evidence: [planDirectory] } };
  }

  if (editCount === 0 && (blockers || []).length === 0) {
    return { outcome: 'no-change' };
  }

  const escalation = buildEscalation({
    decision: ESCALATION_DECISION,
    evidence: [`presence:${presence.status}`, ...presenceEvidence],
  });
  return { outcome: 'needs-human-decision', escalation };
}

module.exports = { decideRetry };
