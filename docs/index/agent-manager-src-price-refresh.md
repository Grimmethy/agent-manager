# agent-manager: src/price-refresh/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## chrome

- `src/price-refresh/chrome-bridge.js` -- A Node.js module that drives local Chrome via its DevTools debugging port, exposing navigate and readPage methods with CAPTCHA detection.
- `src/price-refresh/chrome-bridge.test.js` -- This file is a Node.js test suite that exercises a ChromeBridge WebSocket client by stubbing net.connect and http.get and checking how it sends requests and parses masked and unmasked text frames and CDP replies.

## results

- `src/price-refresh/results.js` -- Validates and atomically writes price-refresh run results, with closed outcome codes, to 'data/price-refresh/<runId>.json'.
- `src/price-refresh/results.test.js` -- Tests for the price-refresh results module, checking that run outcomes are valid and that writeRunResults saves and validates run data correctly.

## other

- `src/price-refresh/index.js` -- Starts a single owner-triggered price-refresh run that builds a worklist, drives local Chrome through CDP, and saves the results to JSON.
- `src/price-refresh/run-loop.js` -- Sequential run loop for a price-refresh agent that visits each product URL in order, paces page visits at least 3 seconds apart, enforces a 60-visit cap, and stops early on challenges.
- `src/price-refresh/worklist.js` -- It builds a normalized worklist of warhammer.com product URLs by fetching items from the private trade-calculator API.
<!-- wiki-index:end -->
