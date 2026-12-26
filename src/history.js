'use strict';

// src/history.js -- history event recording for cross-project operations.
//
// Mirrors src/pipeline-history.js (the unified NDJSON log) but scoped to the
// critical-borrow-failed event type and the specific fields that event needs:
// criticalTaskId, criticalProject, homeProject, timestamp. The pipeline-history
// log is the destination so every failure is visible alongside premium borrows
// and other audit trails in one file; callers pass the home pipeline dir so the
// event lands on the lane's home project, not the project it tried to borrow
// from (the failure is about the home project's borrowing path, not the
// target's state).
//
// Contract: best-effort only. A write failure here must never break the real
// borrow path -- same rule every other audit trail in this codebase holds.

const fs = require('fs');
const path = require('path');
const { logPipelineEvent } = require('./pipeline-history.js');

const EVENT_TYPES = ['critical-borrow-failed'];

function logHistoryEvent(homePipelineDir, eventType, entry) {
  if (!EVENT_TYPES.includes(eventType)) return false;
  if (!homePipelineDir) return false;
  // Normalize entry: require the four fields the event type needs, add timestamp
  // if the caller did not supply one. The pipeline-history log wraps everything
  // in { at, type, ...entry } so the timestamp is redundant there -- but the
  // contract for this event type includes timestamp as a first-class field, so
  // keep it explicit in the entry itself for callers that read the log directly.
  const normalized = {
    criticalTaskId: entry.criticalTaskId || null,
    criticalProject: entry.criticalProject || null,
    homeProject: entry.homeProject || null,
    timestamp: entry.timestamp || new Date().toISOString(),
  };
  return logPipelineEvent(homePipelineDir, eventType, normalized);
}

module.exports = { logHistoryEvent, EVENT_TYPES };
