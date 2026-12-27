'use strict';

const fs = require('fs');
const path = require('path');
const atomic = require('../atomic-write.js');

// Closed outcome list for price-refresh runs. Every writer in this module
// validates per-item outcomes against this set before touching disk, so the
// sequential run loop, the chrome bridge, and the results writer all agree on
// what "done" looks like.
const OUTCOMES = Object.freeze({
  ok: 'ok',
  page_failed: 'page_failed',
  challenge_stop: 'challenge_stop',
  not_connected: 'not_connected',
  cap_reached: 'cap_reached',
});

const VALID_OUTCOMES = new Set(Object.values(OUTCOMES));

const DATA_DIR = path.resolve(__dirname, '..', 'data', 'price-refresh');

// Write a price-refresh run's results to `data/price-refresh/<runId>.json`.
//
// Validates `runId` (non-empty string) and every item's `outcome` against the
// closed OUTCOMES list before any I/O happens, so a bad outcome never lands on
// disk. The file is written atomically; the parent
// directory is created with { recursive: true } if it does not exist.
//
// Never writes outside `data/price-refresh/`.
function writeRunResults({ runId, results }) {
  if (typeof runId !== 'string' || runId.length === 0) {
    throw new Error('writeRunResults: runId must be a non-empty string');
  }
  if (!Array.isArray(results)) {
    throw new Error('writeRunResults: results must be an array');
  }
  for (const item of results) {
    if (!item || typeof item !== 'object') {
      throw new Error('writeRunResults: each result item must be an object');
    }
    if (typeof item.outcome !== 'string' || !VALID_OUTCOMES.has(item.outcome)) {
      throw new Error(
        `writeRunResults: invalid outcome "${item && item.outcome}" for item ${JSON.stringify(item)}`,
      );
    }
  }

  const file = path.join(DATA_DIR, `${runId}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomic.writeJsonAtomicSync(file, { results });
}

module.exports = { OUTCOMES, writeRunResults };
