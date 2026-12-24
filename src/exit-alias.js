'use strict';

// Pure helpers for naming exit-code aliases per stage. No I/O.
//
// exitAliasName(stage) -> '<STAGE>_EXIT' or null (missing, empty, or 'unknown' stage).
// exitAliasLines(tier, exitOf) -> ['<NAME>_EXIT=<N>', ...], one per tool call whose
//   exitOf(call) yields a value. The token derives from tier.stage only, never call.tool.

function exitAliasName(stage) {
  if (typeof stage !== 'string' || stage === '' || stage === 'unknown') return null;
  const base = stage.toUpperCase().replace(/[^A-Za-z0-9]/g, '_');
  return `${base}_EXIT`;
}

function exitAliasLines(tier, exitOf) {
  const name = exitAliasName(tier && tier.stage);
  if (name === null) return [];
  const log = Array.isArray(tier.toolCallLog) ? tier.toolCallLog : [];
  const lines = [];
  for (const call of log) {
    const value = exitOf(call);
    if (value === undefined || value === null) continue;
    lines.push(`${name}=${value}`);
  }
  return lines;
}

module.exports = { exitAliasName, exitAliasLines };
