'use strict';

// HUB0503: the reviewer was told to expect a JSON array and rejected valid
// decompose IMPLEMENT drafts as "numbered prose, not the required JSON array"
// even though `task.subTaskProposals` on the record already held a valid 2+
// entry array of {title, rawText} objects. The guidance was fixed in a
// separate pass; this module is the safety net: detect that specific format
// rejection when it shows up on a record with valid sub-task proposals and
// let the reviewer have one do-over.
//
// Contract:
//   isFormatOnlyRejection(verdict, record) -> boolean
//     True only when the REJECT ground is the "numbered prose / not the
//     required JSON array" message AND the record's subTaskProposals parses
//     to a valid array of 2+ {title, rawText} entries (i.e.
//     structuredSubTasksLine does NOT start with the NONE VALID sentinel).
//   runWithFormatRetry(reviewFn, record) -> final verdict
//     Call reviewFn once. If the result is a format-only REJECT, call
//     reviewFn exactly one more time and return the second verdict.
//     Otherwise return the first verdict. Never calls reviewFn more than
//     twice. No timers.

const { structuredSubTasksLine } = require('./review-task.js');

// The reviewer's free-text REJECT ground for this specific format issue
// comes in several flavours (see HUB0503 human design decision). Match any of
// them so the predicate fires regardless of which exact wording the model
// produced.
const FORMAT_ONLY_REJECT_PATTERN =
  /numbered prose|prose list|is prose rather than|not the required JSON array|not a JSON array/i;

// structuredSubTasksLine returns a string starting with one of two sentinels:
//   "STRUCTURED SUB-TASKS ON THE RECORD: a valid array of ..."  (valid)
//   "STRUCTURED SUB-TASKS ON THE RECORD: NONE VALID ..."       (invalid)
// The contract says a valid record has subTaskProposals that parse to 2+
// entries each with title and rawText -- exactly what structuredSubTasksLine
// checks. We reuse it rather than duplicating the validation.
function isSubTaskProposalsValid(record) {
  if (!record || typeof record !== 'object') return false;
  const line = structuredSubTasksLine(record);
  if (typeof line !== 'string') return false;
  return !line.startsWith('STRUCTURED SUB-TASKS ON THE RECORD: NONE VALID');
}

// A verdict reaching us here is a review result object. The review path sets
// `blockedReason` on the record when the verdict is 'blocked'; the rejection
// text lives there. We treat any verdict whose blockedReason matches the
// format-only pattern as a candidate and confirm the record has valid
// sub-task proposals before calling it a format-only REJECT.
function isFormatOnlyRejection(verdict, record) {
  if (!verdict || typeof verdict !== 'object') return false;
  const reason = verdict.blockedReason || (verdict && verdict.reason);
  if (typeof reason !== 'string') return false;
  if (!FORMAT_ONLY_REJECT_PATTERN.test(reason)) return false;
  if (!isSubTaskProposalsValid(record)) return false;
  return true;
}

async function runWithFormatRetry(reviewFn, record) {
  if (typeof reviewFn !== 'function') {
    throw new TypeError('runWithFormatRetry: reviewFn must be a function');
  }
  const first = await reviewFn(record);
  if (isFormatOnlyRejection(first, record)) {
    const second = await reviewFn(record);
    return second;
  }
  return first;
}

module.exports = { isFormatOnlyRejection, runWithFormatRetry };
