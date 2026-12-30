'use strict';

// Critical before pin (borrowed critical tick): does a task record sit on the critical list? Used by critical_before_pin in scripts/local-worker.sh.
// checkCriticalBeforePin never throws: any error comes back as { before: false, error }.

const fs = require('fs');
const { readCriticalState, criticalRank } = require('./critical-state.js');

function checkCriticalBeforePin({ pipelineDir, recordFile } = {}) {
  try {
    const state = readCriticalState(pipelineDir);
    if (!state || state.unreadable) return { before: false, error: 'critical list unreadable' };
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record)) return { before: false, error: 'record is not a JSON object' };
    const rank = criticalRank(record, state.items || [], { pipelineDir, cache: new Map() });
    return { before: Number.isFinite(rank) };
  } catch (err) {
    return { before: false, error: err && err.message ? err.message : String(err) };
  }
}

function criticalBeforePin(opts) {
  return checkCriticalBeforePin(opts).before === true;
}

module.exports = { checkCriticalBeforePin, criticalBeforePin };

if (require.main === module) {
  const [pipelineDir, recordFile] = process.argv.slice(2);
  const r = checkCriticalBeforePin({ pipelineDir, recordFile });
  if (r.error) process.stderr.write(`pin-critical: ${r.error}\n`);
  process.exit(r.before ? 0 : 1);
}
