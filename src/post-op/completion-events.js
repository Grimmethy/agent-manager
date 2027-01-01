'use strict';

// In-process event for a feature reaching complete. No timer and no polling: listeners run only when
// emitFeatureCompleted is called, which the status derivation in wiki-index/feature-status.js does on a transition.
const { EventEmitter } = require('events');

const emitter = new EventEmitter();
const EVENT = 'feature-completed';

// Registers fn(featureId). Returns an unsubscribe function.
function subscribeFeatureCompleted(fn) {
  emitter.on(EVENT, fn);
  return () => emitter.off(EVENT, fn);
}

function emitFeatureCompleted(featureId) {
  const payload = { featureId, status: 'complete', timestamp: new Date().toISOString() };
  emitter.emit(EVENT, payload);
}

// True when at least one listener is subscribed. Reads the same emitter and EVENT that emitFeatureCompleted uses.
function hasFeatureCompletedListener() {
  return emitter.listenerCount(EVENT) > 0;
}

// True only when the status moves from not complete to complete.
function isCompletionTransition(prev, next) {
  return prev !== 'complete' && next === 'complete';
}

module.exports = { subscribeFeatureCompleted, emitFeatureCompleted, hasFeatureCompletedListener, isCompletionTransition };
