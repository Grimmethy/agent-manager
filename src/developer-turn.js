'use strict';

// Developer turn (step 4 of 8 of the developer-case chain). runDeveloperTurn runs one read-only developer case through the
// existing runPlanWithTools loop and returns exactly one handoff from a fixed set, or null. It never writes files: allowWrite
// stays false and no write tool is added. Every null and every returned handoff is logged once through logDeveloperCase, so
// no dismissal is silent. Logged fields are ids, classes and outcomes only, never prompt or repo text.

const HANDOFF_KINDS = ['link-dependsOn', 'rewrite-split', 'add-file-or-tool', 'fix-pipeline-fault', 'archive', 'design-gap', 'send-back'];

function defaultDeps() {
  return {
    runPlanWithTools: require('./local-tool-client.js').runPlanWithTools,
    logDeveloperCase: require('./developer-case-log.js').logDeveloperCase,
  };
}

function buildPrompt(caseInput, level) {
  const lines = [
    'You are the developer for one failed pipeline case. You may read files, but you cannot write.',
    `Level: ${level}`,
    `Task: ${String(caseInput.taskId || '')}`,
    `Cause class: ${String(caseInput.causeClass || '')}`,
  ];
  if (typeof caseInput.context === 'string' && caseInput.context.trim()) lines.push('', caseInput.context.trim());
  lines.push('', 'Reply with exactly one JSON object: {"kind": <one of ' + HANDOFF_KINDS.join(', ') + '>, ...}.');
  return lines.join('\n');
}

// Reads the last JSON object in the reply. Prose with no object returns null.
function parseHandoff(text) {
  const s = String(text || '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(s.slice(start, end + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// A split needs at least two parts, each with a non-empty title.
function isValidSplit(h) {
  if (!Array.isArray(h.parts) || h.parts.length < 2) return false;
  return h.parts.every((p) => p && typeof p === 'object' && typeof p.title === 'string' && p.title.trim() !== '');
}

async function runDeveloperTurn({ caseInput, level } = {}, deps = defaultDeps()) {
  const c = caseInput && typeof caseInput === 'object' ? caseInput : {};
  const base = { type: 'developer-turn', taskId: c.taskId, featureId: c.featureId, level, causeClass: c.causeClass };
  const log = (action, outcome) => deps.logDeveloperCase({ ...base, action, outcome });

  let result;
  try {
    result = await deps.runPlanWithTools({
      prompt: buildPrompt(c, level),
      allowWrite: false,
      source: 'developer-case',
      taskId: c.taskId,
      stage: 'developer-case',
      consumer: 'developer-turn',
      extraRoots: Array.isArray(c.extraRoots) ? c.extraRoots : [],
      readOnlyRoots: Array.isArray(c.readOnlyRoots) ? c.readOnlyRoots : [],
    });
  } catch {
    log('pass-up', 'turn-error');
    return null;
  }

  // No handoff object in the reply (prose, empty, or the tools-disabled fallback) is a null turn, never an archive.
  const handoff = parseHandoff(result && result.response);
  if (!handoff) {
    log('pass-up', 'null-turn');
    return null;
  }
  if (!HANDOFF_KINDS.includes(handoff.kind)) {
    log('pass-up', 'bad-kind');
    return null;
  }
  if (handoff.kind === 'rewrite-split' && !isValidSplit(handoff)) {
    log('pass-up', 'invalid-split');
    return null;
  }
  log('developer', handoff.kind);
  return handoff;
}

module.exports = { runDeveloperTurn, HANDOFF_KINDS, parseHandoff, isValidSplit };
