'use strict';

// The critical-state ledger: one JSON line per slot change (outcome 'set', 'refused' or 'clear') in <shared instances dir>/slot-ledger.jsonl.
// Append-only, never rewritten. appendLedger THROWS when the write fails; critical-state.js counts that failure and carries on, so a broken
// ledger never blocks a set or a clear. No timers.
const fs = require('fs');
const path = require('path');
const { sharedInstancesDir } = require('./instances-dir.js');

const LEDGER_FILE = 'slot-ledger.jsonl';
const ledgerPath = (pipelineDir) => path.join(sharedInstancesDir(pipelineDir || process.cwd()), LEDGER_FILE);

function appendLedger(pipelineDir, entry) {
  const file = ledgerPath(pipelineDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

function readRows(pipelineDir) {
  let text = '';
  try { text = fs.readFileSync(ledgerPath(pipelineDir), 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* a damaged line is skipped */ }
  }
  return rows;
}

// -> the most recent 'clear' entry, or null when the ledger has none.
function readLastClear(pipelineDir) {
  const rows = readRows(pipelineDir);
  for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i].outcome === 'clear') return rows[i];
  return null;
}

module.exports = { appendLedger, readLastClear, LEDGER_FILE, ledgerPath };
