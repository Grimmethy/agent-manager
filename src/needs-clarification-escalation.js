'use strict';

const MAX_ATTEMPTS = 3;
const ADVISORY_TEXT = 'needs-clarification-triage: invalid-premise (deterministic gate), unverified by a resolution signal or vote -- flagged for a human';

function isEligible(record, startedMs) {
  if (!record || record.premiumPriority !== true) return false;
  if (record.ncTriageDecision !== 'leave-for-human') return false;
  if (record.ncOwnerAskedAt) return false;
  if (record.ncOwnerAskState === 'failed') return false;
  const reviewed = Date.parse(record.ncTriageReviewedAt);
  return Number.isFinite(reviewed) && reviewed < startedMs;
}

function defaultAskOwner(record) {
  if (!Array.isArray(record.history)) record.history = [];
  record.history.push({
    kind: 'owner-question',
    taskId: record.id,
    parkedAt: record.ncTriageReviewedAt,
    at: new Date().toISOString(),
    text: ADVISORY_TEXT,
  });
}

function escalateParkedPremium(records, opts) {
  const options = opts || {};
  const askOwner = options.askOwner || defaultAskOwner;
  const writeRecord = options.writeRecord;
  const passStartedAt = options.passStartedAt;
  const summary = { asked: 0, failed: 0, skipped: 0 };
  if (options.flagValue === 'off') return summary;
  const startedMs = Date.parse(passStartedAt);
  for (const record of records || []) {
    if (!isEligible(record, startedMs)) {
      summary.skipped += 1;
      continue;
    }
    record.ncOwnerAskedAt = new Date().toISOString();
    record.ncOwnerAskState = 'pending';
    writeRecord(record);
    try {
      askOwner(record, { passStartedAt: passStartedAt, writeRecord: writeRecord });
    } catch (err) {
      record.ncOwnerAskedAt = null;
      record.ncOwnerAskAttempts = (record.ncOwnerAskAttempts || 0) + 1;
      record.ncOwnerAskState = record.ncOwnerAskAttempts >= MAX_ATTEMPTS ? 'failed' : null;
      writeRecord(record);
      summary.failed += 1;
      continue;
    }
    record.ncOwnerAskState = 'sent';
    writeRecord(record);
    summary.asked += 1;
  }
  return summary;
}

module.exports = { escalateParkedPremium: escalateParkedPremium, MAX_ATTEMPTS: MAX_ATTEMPTS };
