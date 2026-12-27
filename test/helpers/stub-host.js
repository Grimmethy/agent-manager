'use strict';

// Stub host for tests. stubHost() returns an object with one function per capability
// (callModel, queueWrite, fileApply). Every capability defaults to a function that throws
// 'unexpected call: <capability name>', so a test cannot reach a model, queue, or file by
// accident. A test overrides only the capabilities it exercises by passing them in.
//
// The returned host also carries an in-memory output buffer (host.output) that captures
// worker and reviewer output, so tests assert on the buffer instead of stdout.

const OUTPUT_TAGS = ['worker', 'reviewer'];

function createOutputBuffer() {
  const entries = [];
  return {
    record(tag, entry) {
      if (!OUTPUT_TAGS.includes(tag)) {
        throw new Error(`output buffer: unknown tag '${tag}' (expected worker or reviewer)`);
      }
      entries.push({ tag, entry });
    },
    entries() {
      return entries.slice();
    },
    byTag(tag) {
      return entries.filter((e) => e.tag === tag).map((e) => e.entry);
    },
    clear() {
      entries.length = 0;
    },
  };
}

function unexpectedCall(name) {
  return () => {
    throw new Error(`unexpected call: ${name}`);
  };
}

function stubHost(overrides = {}) {
  const host = {
    callModel: unexpectedCall('model call'),
    queueWrite: unexpectedCall('queue write'),
    fileApply: unexpectedCall('file-apply'),
    output: createOutputBuffer(),
  };
  for (const key of Object.keys(overrides)) {
    host[key] = overrides[key];
  }
  return host;
}

module.exports = { stubHost, createOutputBuffer };
