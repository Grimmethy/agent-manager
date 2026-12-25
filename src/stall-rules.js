'use strict';

// stall-rules.js -- the plain rules that settle a stalled task with no model call.
// Pure: no fs, no timers, no processes, no network. Returns { action, reason, rule } or null.
// Returning null means the model steps take the case; the stall path does not call this yet (a later item wires it in).

const { ACTIONS } = require('./manager-action');

// Facts the rules read. stallFacts() does not supply these yet; FF-1 is expected to.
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
