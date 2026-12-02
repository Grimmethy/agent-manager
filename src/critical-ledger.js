'use strict';

// Critical-state ledger: an append-only NDJSON trail of every critical-slot set,
// refused set, and clear, so a clear can always be traced to who or what made it,
// when, and why. Best-effort: a write failure must never break the real operation
// being recorded, so appendLedger never throws. Reads happen only on demand.

const fs = require('fs');
const path = require('path');

const LEDGER_FILENAME = 'critical-state-ledger.jsonl';

let ledgerWriteErrors = 0;

function ledgerPath(pipelineDir) {
  return path.join(pipelineDir, 'instances', LEDGER_FILENAME);
}

function appendLedger(pipelineDir, entry) {
  try {
    const e = entry || {};
    const record = {
      time: e.time || new Date().toISOString(),
      event: e.event,
      slot: e.slot,
      by: e.by,
      reason: e.reason,
    };
    const dir = path.join(pipelineDir, 'instances');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(ledgerPath(pipelineDir), `${JSON.stringify(record)}\n`);
  } catch (err) {
    ledgerWriteErrors += 1;
    try {
      process.stderr.write(`critical-ledger: append failed: ${err && err.message ? err.message : String(err)}\n`);
    } catch {
      // stderr unavailable -- still must not throw
    }
  }
}

function readLastClear(pipelineDir) {
  let raw;
  try {
    raw = fs.readFileSync(ledgerPath(pipelineDir), 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      // skip malformed (e.g. torn append) so earlier valid clears stay visible
      continue;
    }
    if (parsed && parsed.event === 'clear') return parsed;
  }
  return null;
}

module.exports = { appendLedger, readLastClear };
