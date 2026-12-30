'use strict';

const crypto = require('crypto');
const path = require('path');

const { buildWorklist } = require('./worklist.js');
const { ChromeBridge } = require('./chrome-bridge.js');
const { runLoop } = require('./run-loop.js');
const { writeRunResults } = require('./results.js');

/**
 * Owner-triggered entry point for a single price-refresh run.
 *
 * Wires the four price-refresh modules together in the order they depend on
 * each other:
 *
 *   1. worklist   – fetch the items that need price work from the
 *                    trade-calculator API.
 *   2. chrome-bridge – open a CDP connection to the owner's local Chrome
 *                       (with the price-refresh extension loaded).
 *   3. run-loop  – visit each item sequentially, pace-aware, page-cap aware,
 *                    challenge-aware.
 *   4. results   – validate and write the outcomes to disk.
 *
 * This function is a single awaited async flow. It does NOT schedule any
 * repeating timer (no setInterval, no cron, no recurring loop); the run
 * terminates when every worklist item has been visited or a terminal
 * outcome (challenge, not-connected, cap) forces an early stop.
 *
 * @returns {Promise<{runId: string, resultsFile: string}>}
 */
async function startPriceRefresh() {
  const runId = crypto.randomUUID();

  const worklist = await buildWorklist();
  const bridge = new ChromeBridge();
  const results = await runLoop(worklist, bridge);

  const resultsFile = path.resolve(
    __dirname,
    '..',
    'data',
    'price-refresh',
    `${runId}.json`,
  );
  writeRunResults({ runId, results });

  return { runId, resultsFile };
}

module.exports = { startPriceRefresh };
