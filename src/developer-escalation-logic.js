'use strict';

// Developer escalation logic (step 1 of 3): pure. Given the level a developer case failed at, decides whether it moves to the
// next level of DEVELOPER_CHAIN. No model call, no file access. It never throws.

const { DEVELOPER_CHAIN } = require('./developer-escalation.js');

const CEO = 'ceo';

// Check order: unknown level, ceo, cut smaller, escalate. findings is returned as a new array; the input is not changed.
function escalateToNextDeveloper(task, currentLevel, findings) {
  const carried = Array.isArray(findings) ? findings.slice() : [];
  const index = DEVELOPER_CHAIN.indexOf(currentLevel);
  if (index === -1) return { state: 'failed', next: null, reason: 'unknown-level', findings: carried };
  if (currentLevel === CEO) return { state: 'failed', next: null, reason: 'chain-exhausted', findings: carried };
  // P-11: cut the task smaller before a bigger model gets it.
  if (!(task && task.cutSmaller === true)) return { state: 'cut-smaller', next: null, findings: carried };
  return { state: 'escalate', next: DEVELOPER_CHAIN[index + 1], findings: carried };
}

module.exports = { escalateToNextDeveloper };
