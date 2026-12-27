// Pure classifier for the implement-pass stop reason.
//
// Step 1 of 3: add the classifier, move callers to it (step 2), then remove the
// old ratio check (step 3). This step adds the function and a test only -- no
// caller changes, so main keeps working on its own.
//
// The endClass vocabulary mirrors classifyTurnEnd in src/tool-loop-audit.js,
// which emits: 'tool-calls' | 'stop' | 'length' | 'length-tool-call-suspected'
// | 'unknown' | 'other'. That file requires ./config.js, so we keep the string
// list local here to avoid pulling I/O into a pure module.

const ACCEPTED_END_CLASSES = ['stop', 'length', 'length-tool-call-suspected', 'tool-calls', 'other'];

/**
 * Classify the implement-pass stop reason.
 *
 * @param {{ turnsUsed: number, maxTurns: number, endClass: string }} params
 * @returns {'budget-exhausted' | 'stop' | 'length' | 'length-tool-call-suspected' | 'tool-calls' | 'other' | 'unknown'}
 */
function classifyImplementStop({ turnsUsed, maxTurns, endClass }) {
  // A missing or unrecognised endClass maps to 'unknown', never to
  // 'budget-exhausted'. Check endClass first so the real end reason
  // (or 'unknown') wins over the budget check when endClass is bad.
  if (typeof endClass !== 'string' || !ACCEPTED_END_CLASSES.includes(endClass)) {
    return 'unknown';
  }
  if (typeof turnsUsed === 'number' && typeof maxTurns === 'number' && turnsUsed >= maxTurns) {
    return 'budget-exhausted';
  }
  return endClass;
}

module.exports = { classifyImplementStop };
