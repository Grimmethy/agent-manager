'use strict';

// Pure helper for collecting the set of exit-code aliases that a task's recorded
// output can emit. No I/O, no side effects.
//
// Mirrors the alias derivation in src/recorded-tool-output.js:
//   1. If the tier has a valid stage (not unknown/empty), use exitAliasName(tier.stage)
//      to derive a base name, then one alias line per call in that tier's toolCallLog.
//   2. Otherwise, derive from the executed command (exitAliasNameFromCommand), falling
//      back to the tool name (exitAliasNameFromTool).
//
// The helper collects alias strings (e.g. "GREP_EXIT=3") into a Set for deduplication,
// then returns them as a sorted array.

const { exitAliasName, exitAliasLines, exitAliasNameFromCommand, exitAliasNameFromTool } = require('./exit-alias.js');

// Reads the same field the exit_code= line uses, and nothing else.
function exitOf(call) {
  return (call && call.result && typeof call.result === 'object') ? call.result.exitCode : undefined;
}

// Returns the list of alias strings (e.g. ["GREP_EXIT=3", "RG_EXIT=0"]) that the
// recorded output can emit. Empty array when no recorded calls yield an alias.
function allowedExitAliases(draftAttempts) {
  const aliases = new Set();
  if (!Array.isArray(draftAttempts)) return [];
  for (const attempt of draftAttempts) {
    if (!attempt || !Array.isArray(attempt.tiers)) continue;
    for (const tier of attempt.tiers) {
      if (!tier || !Array.isArray(tier.toolCallLog)) continue;
      for (const call of tier.toolCallLog) {
        if (!call || typeof call !== 'object') continue;
        const result = call.result;
        if (!result || typeof result !== 'object') continue;
        if (result.exitCode === undefined || result.exitCode === null) continue;
        const name = exitAliasName(tier.stage);
        if (name !== null) {
          for (const line of exitAliasLines(tier, exitOf)) {
            aliases.add(line);
          }
        } else {
          const cmdAlias = exitAliasNameFromCommand(call);
          const fallbackAlias = cmdAlias !== null ? cmdAlias : exitAliasNameFromTool(call);
          if (fallbackAlias !== null) {
            aliases.add(`${fallbackAlias}=${result.exitCode}`);
          }
        }
      }
    }
  }
  return Array.from(aliases).sort();
}

// Formats the single line: "ALLOWED EXIT ALIASES: <sorted, comma-separated list>"
// when non-empty, or "ALLOWED EXIT ALIASES: none" when empty.
function formatAllowedExitAliasesLine(aliases) {
  if (!Array.isArray(aliases) || aliases.length === 0) {
    return 'ALLOWED EXIT ALIASES: none';
  }
  return `ALLOWED EXIT ALIASES: ${aliases.join(', ')}`;
}

module.exports = { allowedExitAliases, formatAllowedExitAliasesLine };
