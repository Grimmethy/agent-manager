'use strict';

// Pure parser for 'RESOLUTION: decompose' payloads. Extracts the JSON array of
// {title, rawText} sub-tasks from the text that follows a "RESOLUTION: decompose" line.
// Returns null when the payload is absent, contains no parseable JSON array, or when
// no valid entries survive cleaning. No side effects, no I/O, no timers.
//
// Contract (HUB1284 shared):
//   parseDecomposeResolution(payloadText) -> Array<{title: string, rawText: string}> | null

function parseDecomposeResolution(payloadText) {
  if (!payloadText || typeof payloadText !== 'string') return null;

  // Use the same extractFirstJsonArray strategy as parseSubTaskProposals: find the
  // first balanced-bracket JSON array in the payload. This handles prose before/after
  // the array (which is common in agentic responses) without greedy regex corruption.
  const { extractFirstJsonArray } = require('./agentic-draft-common.js');
  const candidate = extractFirstJsonArray(payloadText);
  if (!candidate) return null;

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }

  if (!Array.isArray(parsed)) return null;

  // Clean and validate: each entry needs a non-empty title and rawText.
  const cleaned = parsed
    .filter((t) => t && typeof t === 'object' && typeof t.title === 'string' && t.title.trim() && typeof t.rawText === 'string' && t.rawText.trim())
    .map((t) => ({
      title: t.title.trim(),
      rawText: t.rawText.trim(),
    }));

  return cleaned.length > 0 ? cleaned : null;
}

module.exports = {
  parseDecomposeResolution,
};
