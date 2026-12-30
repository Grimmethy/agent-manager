'use strict';

const { OUTCOMES } = require('./results.js');

const PAGE_VISIT_CAP = 60;
const PACE_MS = 3000;

// Single awaited deadline: resolves after `ms` milliseconds. Used by the run
// loop to enforce the minimum 3000 ms gap between page visits without
// setInterval, setTimeout loops, or cron.
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Sequential run loop for the price-refresh agent.
//
// Visits each worklist item exactly once, in order, awaiting each page visit
// before moving to the next. Waits at least `PACE_MS` between pages. Stops
// early if a challenge is detected (emitting `challenge_stop` for the
// offending item and terminating) or if the page-visit cap is reached
// (emitting `cap_reached` for the remaining items). Failed pages are never
// retried; one outcome per item is emitted regardless.
//
// @param {Array<{itemId: string, productUrl: string}>} worklist - Items to visit
// @param {object} bridge - Injected Chrome bridge with .navigate() and .readPage()
// @returns {Promise<Array<{url: string, outcome: string, price?: number}>>}
async function runLoop(worklist, bridge) {
  const outcomes = [];
  let pageVisits = 0;

  for (let i = 0; i < worklist.length; i++) {
    const item = worklist[i];
    const url = item.productUrl;

    // Enforce the page-visit cap before starting a new page.
    if (pageVisits >= PAGE_VISIT_CAP) {
      outcomes.push({ url, outcome: OUTCOMES.cap_reached });
      continue;
    }

    // Wait between pages (not before the first one).
    if (i > 0) {
      await sleep(PACE_MS);
    }

    pageVisits += 1;

    let navigateResult;
    try {
      navigateResult = await bridge.navigate(url);
    } catch (err) {
      if (err.code === 'CHALLENGE_DETECTED') {
        outcomes.push({ url, outcome: OUTCOMES.challenge_stop });
        break;
      }
      if (err.code === 'NOT_CONNECTED') {
        outcomes.push({ url, outcome: OUTCOMES.not_connected });
        break;
      }
      outcomes.push({ url, outcome: OUTCOMES.page_failed });
      continue;
    }

    if (navigateResult && navigateResult.hasChallenge) {
      outcomes.push({ url, outcome: OUTCOMES.challenge_stop });
      break;
    }

    let readResult;
    try {
      readResult = await bridge.readPage();
    } catch (err) {
      if (err.code === 'CHALLENGE_DETECTED') {
        outcomes.push({ url, outcome: OUTCOMES.challenge_stop });
        break;
      }
      outcomes.push({ url, outcome: OUTCOMES.page_failed });
      continue;
    }

    const price =
      readResult && Array.isArray(readResult.prices) && readResult.prices.length > 0
        ? readResult.prices[0]
        : undefined;

    outcomes.push({ url, outcome: OUTCOMES.ok, price });
  }

  return outcomes;
}

module.exports = { runLoop };
