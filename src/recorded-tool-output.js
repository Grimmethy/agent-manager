'use strict';

const { exitAliasName, exitAliasLines, exitAliasNameFromCommand, exitAliasNameFromTool } = require('./exit-alias.js');

// Reads the same field the exit_code= line uses, and nothing else.
function exitOf(call) {
  return (call && call.result && typeof call.result === 'object') ? call.result.exitCode : undefined;
}

// Extracts recorded tool/command output from draft attempts for grounding.
// Returns an array of strings, each describing a tool call's output (stdout, stderr,
// exit code) tagged with the stage and tool name for traceability.
//
// Input shape: task.draftAttempts[].tiers[].toolCallLog: [{ tool, args, result: { exitCode, stdout, stderr } }]
// Output: array of strings like:
//   [stage=grep]   tool=run_bash exit_code=0
//                  tool=run_bash stdout:
//                  42:const x = 1;
//
// 2026-11-03 (HUB0939): extracted from src/get-grounding-source.js so the logic can be
// tested independently and reused by other modules that need to surface tool output
// for fact-checking. The original inline function `extractRecordedToolOutput` in
// get-grounding-source.js now delegates to this module for backward compatibility.

function recordedToolOutputText(draftAttempts) {
  if (!Array.isArray(draftAttempts)) return [];
  const outputs = [];
  for (const attempt of draftAttempts) {
    if (!attempt || !Array.isArray(attempt.tiers)) continue;
    for (const tier of attempt.tiers) {
      if (!tier || !Array.isArray(tier.toolCallLog)) continue;
      const stage = tier.stage || 'unknown';
      for (const call of tier.toolCallLog) {
        if (!call || typeof call !== 'object') continue;
        const tool = call.tool || 'unknown';
        const result = call.result;
        if (!result || typeof result !== 'object') continue;
        const lines = [];
        if (result.exitCode !== undefined && result.exitCode !== null) {
          lines.push(`  tool=${tool} exit_code=${result.exitCode}`);
          // Stage-based alias keeps its existing output. A stage-less (or 'unknown') run falls back
          // to the alias derived from the executed command, and only when that is also absent to the tool name.
          if (exitAliasName(tier.stage) !== null) {
            for (const line of exitAliasLines({ stage: tier.stage, toolCallLog: [call] }, exitOf)) {
              lines.push(`  ${line}`);
            }
          } else {
            const cmdAlias = exitAliasNameFromCommand(call);
            const fallbackAlias = cmdAlias !== null ? cmdAlias : exitAliasNameFromTool(call);
            if (fallbackAlias !== null) {
              lines.push(`  ${fallbackAlias}=${result.exitCode}`);
            }
          }
        }
        if (result.stdout && typeof result.stdout === 'string' && result.stdout.trim()) {
          lines.push(`  tool=${tool} stdout:\n${result.stdout}`);
        }
        if (result.stderr && typeof result.stderr === 'string' && result.stderr.trim()) {
          lines.push(`  tool=${tool} stderr:\n${result.stderr}`);
        }
        if (lines.length > 0) {
          outputs.push(`[stage=${stage}] ${lines.join('\n')}`);
        }
      }
    }
  }
  return outputs;
}

module.exports = { recordedToolOutputText };
