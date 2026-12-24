'use strict';

// Tool-call timeout wrapper. When the handler does not settle within limitMs,
// it logs one line (tool, limit_ms, elapsed_ms) and returns a timeout result.
//
// Timing uses a single one-shot setTimeout that is cleared on completion.
// No repeating timer is used, and no timer is re-armed.
//
// JavaScript cannot kill a running handler. When the limit is hit, the handler
// keeps running in the background and this wrapper only stops waiting for it.
//
// A handler that blocks the event loop cannot be interrupted by the timer. If it
// settles at or past limitMs, the same timeout path is applied after the fact.

const { performance } = require('node:perf_hooks');

const TIMED_OUT = Symbol('timed-out');

const defaultLog = (line) => process.stderr.write(`${line}\n`);

function withToolTimeout({ tool, limitMs, handler, log = defaultLog } = {}) {
  if (typeof tool !== 'string' || tool.length === 0) {
    throw new TypeError('tool must be a non-empty string');
  }
  if (typeof limitMs !== 'number' || !Number.isFinite(limitMs) || limitMs <= 0) {
    throw new TypeError('limitMs must be a finite positive number');
  }
  if (typeof handler !== 'function') {
    throw new TypeError('handler must be a function');
  }
  if (typeof log !== 'function') {
    throw new TypeError('log must be a function');
  }

  return async function runWithTimeout() {
    const start = performance.now();
    let timer;
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), limitMs);
    });

    let result;
    try {
      result = await Promise.race([
        Promise.resolve().then(() => handler()),
        limit,
      ]);
    } finally {
      clearTimeout(timer);
    }

    const elapsedMs = Math.round(performance.now() - start);
    if (result === TIMED_OUT || elapsedMs >= limitMs) {
      log(`tool=${tool} limit_ms=${limitMs} elapsed_ms=${elapsedMs}`);
      return { timedOut: true, tool, limitMs, elapsedMs };
    }
    return result;
  };
}

// One tool call under the tool time limit, except a handler that ends its own command only when stuck (the drafting run_bash, buildWriteToolHandlers): the limit
// would throw away the result of a command that ran longer and finished.
async function runToolHandler({ tool, limitMs, handler, args, log }) {
  if (handler.endsOnlyWhenStuck) return handler(args);
  return withToolTimeout({ tool, limitMs, handler: () => handler(args), log })();
}

module.exports = { withToolTimeout, runToolHandler };
