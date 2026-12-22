'use strict';
// critique-revision-retry.js -- bounded regeneration decision for a critique revision call.
// decideRevision is pure apart from the streak map it is handed. recordRevisionBlock writes the block record through an injected appender.

const { isDegenerateRevision } = require('./lib/path-validator.js');

const MAX_REVISION_RETRIES = 2;
const BLOCK_REASON = 'degenerate-revision';

// Returns { action: 'apply' | 'regenerate' | 'block', ... }.
// Order: a non-degenerate revision applies first and clears its streak. A degenerate one regenerates while attempt < MAX_REVISION_RETRIES, then blocks.
function decideRevision({ reviseResult, original, attempt, projectId, pieceId, streaks }) {
  const key = `${projectId || ''}|${pieceId || ''}`;
  const s = streaks && typeof streaks === 'object' ? streaks : {};
  const text = reviseResult && typeof reviseResult === 'object' ? reviseResult.response : undefined;
  const degenerate = !reviseResult || Boolean(reviseResult.degenerate) || isDegenerateRevision({ text, original });
  if (!degenerate) {
    delete s[key];
    return { action: 'apply' };
  }
  s[key] = (s[key] || 0) + 1;
  if (attempt < MAX_REVISION_RETRIES) {
    return { action: 'regenerate', attempt, reason: BLOCK_REASON };
  }
  return {
    action: 'block',
    reason: BLOCK_REASON,
    attempt,
    projectId: projectId || '',
    pieceId: pieceId || '',
    blockedReason: `Critique revision degenerate after ${attempt + 1} attempts -- original draft not applied; owner review needed`,
  };
}

// Writes exactly one 'blocked' history event that carries the reason. appendFn is appendHistoryEvent in production and a stub in tests.
function recordRevisionBlock(task, decision, appendFn) {
  const payload = {
    reason: BLOCK_REASON,
    pieceId: decision.pieceId,
    projectId: decision.projectId,
    attempt: decision.attempt,
    at: new Date().toISOString(),
  };
  appendFn(task, 'blocked', JSON.stringify(payload));
}

module.exports = { MAX_REVISION_RETRIES, BLOCK_REASON, decideRevision, recordRevisionBlock };
