'use strict';

const { createWorkerContext } = require('../../src/worker-context.js');

// Test double: builds a worker context from stub hooks so workers can run
// without a live queue. `stubs` takes optional keys:
//   draft, review, apply -- each an object of hook functions
//   options              -- passed through as the context options
function createFakeWorkerContext(stubs = {}) {
  const s = stubs ?? {};
  const hooks = {
    draft: s.draft ?? {},
    review: s.review ?? {},
    apply: s.apply ?? {},
  };
  return createWorkerContext({ options: s.options ?? {}, hooks });
}

module.exports = { createFakeWorkerContext };
