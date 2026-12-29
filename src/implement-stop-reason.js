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

// A run with no turn cap (claude-* lanes, task.implementTurns.cap === null) cannot run out of turns, so its own 'budget-exhausted' tag is not true:
// it is not counted as an early stop, and the claim is kept out of the next prompt (2026-12-28: 44 of 46 tasks with an early stop had no cap).
function hasNoTurnCap(task) {
  return !!(task && task.implementTurns && task.implementTurns.cap === null);
}

const BUDGET_TAG_RE = /BLOCKER-TYPE[^a-z\n]{0,8}budget-exhausted/i;
const BUDGET_CLAIM_RE = /\bout of (my )?(turns|turn budget)\b|\bturn[- ]budget (is |was |has been )?(exhausted|spent)/i;

// Only the claim goes: the rest of its line (often what work is left) is kept. A line with nothing left after that is dropped.
const TAG_TEXT_RE = /\**BLOCKER-TYPE[^a-z\n]{0,8}budget-exhausted\**[\s.,;:\u2013\u2014-]*/ig;
const VERDICT_TEXT_RE = /^\W*RESOLUTION\W+needs-human-decision\**[\s.,;:\u2013\u2014-]*/i;
const CLAUSE_END_RE = /((?<=[.;:!?,])\s+|\s+(?:--|\u2013|\u2014)\s+)/;

function stripLine(line, tagged) {
  let rest = line.replace(TAG_TEXT_RE, '');
  if (tagged) rest = rest.replace(VERDICT_TEXT_RE, '');
  // split() with a capture group: clauses at even places, the separator after each at the next odd place.
  const parts = rest.split(CLAUSE_END_RE);
  let kept = '';
  for (let i = 0; i < parts.length; i += 2) {
    if (!BUDGET_CLAIM_RE.test(parts[i])) kept += parts[i] + (parts[i + 1] || '');
  }
  if (kept === line) return line;
  return /[a-z0-9]/i.test(kept) ? kept.replace(/\s+$/, '') : null;
}

function stripBudgetClaim(text) {
  const s = String(text || '');
  const tagged = BUDGET_TAG_RE.test(s);
  return s.split('\n').map((line) => stripLine(line, tagged)).filter((line) => line !== null).join('\n').trim();
}

module.exports.hasNoTurnCap = hasNoTurnCap;
module.exports.stripBudgetClaim = stripBudgetClaim;
