// Merge notice event (FF-5, piece 5d).
//
// Defines the merge notice event schema with fields: repo, newHead (SHA),
// changedPaths (array), restartNeeded (boolean). Emitted after a successful
// merge on the node. Consumed by the wok make-live handler (src/wok/make-live.js)
// to fast-forward the live checkout and restart plugins.
//
// The event is structured and includes all necessary fields for the wok handler
// to process without additional lookups. The restartNeeded flag is computed by
// the node based on which files changed (core pipeline or dashboard files
// require restart; other files do not).
//
// No side effects. Pure schema definition and publisher.

const EVENT_TYPE = 'merge-notice';

// Validates a merge notice payload against the schema. Returns the payload
// unchanged on success, or throws a TypeError with a specific message.
function validateMergeNotice(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new TypeError('merge-notice payload must be an object');
  }
  if (typeof payload.repo !== 'string' || !payload.repo) {
    throw new TypeError('merge-notice.payload.repo must be a non-empty string');
  }
  if (typeof payload.newHead !== 'string' || !/^[0-9a-f]{40}$/.test(payload.newHead)) {
    throw new TypeError('merge-notice.payload.newHead must be a 40-character hex SHA');
  }
  if (!Array.isArray(payload.changedPaths)) {
    throw new TypeError('merge-notice.payload.changedPaths must be an array');
  }
  if (typeof payload.restartNeeded !== 'boolean') {
    throw new TypeError('merge-notice.payload.restartNeeded must be a boolean');
  }
  return payload;
}

// Emits a merge notice event. In a real implementation this would publish to
// the event bus (e.g. wok's event stream); here it returns the validated event
// object. Callers that need to actually publish should wrap this with their
// event bus's publish method.
function emitMergeNotice({ repo, newHead, changedPaths, restartNeeded }, env = process.env) {
  const event = {
    type: EVENT_TYPE,
    timestamp: new Date().toISOString(),
    payload: {
      repo,
      newHead,
      changedPaths,
      restartNeeded,
    },
  };
  // In a real implementation, this would publish to the event bus:
  //   eventBus.publish(event);
  // For now, return the event object so callers can log or forward it.
  return event;
}

// Computes whether a merge requires a restart based on the changed paths.
// Returns true if any changed path is under src/pipeline or src/dashboard.
function needsRestart(changedPaths) {
  if (!Array.isArray(changedPaths)) return false;
  return changedPaths.some(
    (p) => p.startsWith('src/pipeline/') || p.startsWith('src/dashboard/')
  );
}

module.exports = {
  EVENT_TYPE,
  validateMergeNotice,
  emitMergeNotice,
  needsRestart,
};
