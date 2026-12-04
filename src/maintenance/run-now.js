'use strict';

// Run-now handler for the owner's maintenance card. Each click is the only trigger.
// The in-flight flag is cleared when the promise returned by start() settles,
// which is the run-completion event. No timers or polling.

function createRunNowHandler({ start }) {
  let inFlight = false;

  return async function runNow() {
    if (inFlight) {
      return { started: false };
    }
    inFlight = true;
    try {
      const result = await start();
      return { started: true, result };
    } finally {
      inFlight = false;
    }
  };
}

function defaultStart() {
  // Required lazily so importing this module does not load the Chrome bridge.
  const { startPriceRefresh } = require('../price-refresh/index.js');
  return startPriceRefresh();
}

const runNow = createRunNowHandler({ start: defaultStart });

module.exports = { createRunNowHandler, runNow };
