// Node capabilities switch (FF-5, grimm-as-a-node).
//
// Reads the node registry and answers whether a node has specific capabilities
// (e.g. isReviewCapable(nodeId)). Imported by pipeline-ops to gate whether a
// node runs the full pipeline (review, verify, merge) or hands off to wok via
// the outbox.
//
// The capabilities field lives on the node record in src/node-registry.js and
// is written by registerNode (CLI --capabilities flag) or updated by a
// heartbeat (payload.capabilities). Known keys are validated against the
// CAPABILITY_KEYS list in node-registry.js; unknown keys are dropped silently.
//
// Pure functions, no side effects. Safe to call from the drain loop.

const { loadNodes, reviewCapableMode } = require('./node-registry');

const KNOWN_KEYS = ['reviewCapable'];

// Returns the full capabilities object for a node, or {} if the node is
// unknown or has no capabilities field.
function nodeCapabilities(nodeId, env = process.env) {
  const nodes = loadNodes(env);
  const record = nodes[nodeId];
  if (!record || typeof record.capabilities !== 'object' || record.capabilities === null) {
    return {};
  }
  return record.capabilities;
}

// Returns true if the node's record says reviewCapable is "true". A node that
// has not registered any capabilities (or has reviewCapable: "false") is not
// review-capable and must hand drafts to wok via the outbox.
function isReviewCapable(nodeId, env = process.env) {
  const caps = nodeCapabilities(nodeId, env);
  return caps.reviewCapable === 'true';
}

// Returns true if the node's record says mergeCapable is "true". Currently
// unused (reviewCapability implies merge) but kept as a separate gate for
// future phases where merge might be restricted independently.
function isMergeCapable(nodeId, env = process.env) {
  const caps = nodeCapabilities(nodeId, env);
  return caps.mergeCapable === 'true';
}

// The review-capability mode for a node read from the given registry object: 'off' or 'shadow'. Delegates to reviewCapableMode in node-registry.js,
// which is the single place that interprets the stored reviewCapable value.
function nodeReviewMode(nodeId, registry) {
  return reviewCapableMode(registry, nodeId);
}

// Returns the list of known capability keys the registry accepts. Exposed for
// tests and for nodes that want to validate their own heartbeat payloads.
function knownCapabilityKeys() {
  return [...KNOWN_KEYS];
}

module.exports = {
  nodeCapabilities,
  isReviewCapable,
  isMergeCapable,
  nodeReviewMode,
  knownCapabilityKeys,
};
