'use strict';

// stall-rules.js -- the plain rules that settle a stalled task with no model call.
// Pure: no fs, no timers, no processes, no network. Returns { action, reason, rule } or null.
// Returning null means the model steps take the case. readStalledQuestion in src/question-handler.js calls this first.

const { ACTIONS } = require('./manager-action');

// Facts the rules read. These come from ruleFacts in src/stall-rule-facts.js.
const REQUIRED_FACTS = [
  'stage',
  'claimed',
  'movedSinceStall',
  'waitsOnUnmerged',
  'premiumPriority',
  'blockedSinceAnswer',
];

// Stages that always go to the model steps.
const MODEL_STAGES = ['blocked', 'needs-clarification'];

// Checked in order; the first match wins.
const RULES = [
  {
    id: 'moved-or-claimed',
    action: 'leave',
    match: (f) => f.claimed === true || f.movedSinceStall === true,
    reason: (f) => (f.claimed === true
      ? 'claimed by a lane since the stall'
      : 'requeued or abandoned since the stall'),
  },
  {
    id: 'waits-on-unmerged',
    action: 'leave',
    match: (f) => f.waitsOnUnmerged === true,
    reason: () => 'waits on a task that is not merged yet',
  },
  {
    id: 'pin-held-premium',
    action: 'pin',
    match: (f) => f.stage === 'unclaimed' && f.premiumPriority === true && f.blockedSinceAnswer === true,
    reason: () => 'already premium and a lane blocked it since the answer; pin to hold first place',
  },
  {
    id: 'premium-unclaimed',
    action: 'premium',
    match: (f) => f.stage === 'unclaimed' && f.premiumPriority === false,
    reason: () => 'unclaimed and not premium',
  },
  {
    // A lane keeps a task on its skip list for a short time and then tries it again by itself. Left alone once; when the same notice comes back, the model steps take it.
    id: 'lane-skip-list',
    action: 'leave',
    match: (f) => f.stage === 'unclaimed' && f.premiumPriority === true && f.onSkipList === true && f.skipListLeftBefore === false,
    reason: () => 'on one lane\'s skip list, which ends by itself; it stalls again if no lane has taken it by the next notice',
  },
];

function decideByRule(facts, rules = RULES) {
  if (!facts || typeof facts !== 'object') return null;
  if (MODEL_STAGES.includes(facts.stage)) return null;
  for (const key of REQUIRED_FACTS) {
    if (facts[key] === undefined || facts[key] === null) return null;
  }
  for (const rule of rules) {
    if (!rule.match(facts)) continue;
    // Guard: an action outside the closed list is never returned.
    if (!ACTIONS.includes(rule.action)) return null;
    return { action: rule.action, reason: rule.reason(facts), rule: rule.id };
  }
  return null;
}

module.exports = { decideByRule, RULES, REQUIRED_FACTS, MODEL_STAGES };
