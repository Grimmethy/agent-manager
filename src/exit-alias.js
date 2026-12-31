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

// Derives the exit alias from the program actually executed: the command in the
// recorded call's input (call.input.command or call.args.command), not the tool name.
// Leading VAR=value assignments are skipped and a path-qualified binary keeps only its
// last segment. Returns null for a missing, non-string or empty command.
function exitAliasNameFromCommand(call) {
  const source = call && typeof call === 'object' ? (call.input || call.args) : null;
  const command = source && typeof source.command === 'string' ? source.command : '';
  const tokens = command.trim().split(/\s+/).filter((t) => t !== '');
  const program = tokens.find((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
  if (program === undefined) return null;
  const binary = program.split('/').pop();
  if (binary === '') return null;
  return exitAliasName(binary);
}

// Tool-name fallback, used only when neither the stage nor the executed command yields an alias.
// Sanitises call.tool exactly as exitAliasName sanitises a stage. Returns null for a missing or 'unknown' tool.
function exitAliasNameFromTool(call) {
  const tool = call && typeof call === 'object' ? call.tool : undefined;
  return exitAliasName(tool);
}

module.exports = { exitAliasName, exitAliasLines, exitAliasNameFromCommand, exitAliasNameFromTool };
