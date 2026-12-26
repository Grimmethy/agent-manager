'use strict';

// stall-decision.js -- given a known cause, a quote, the stage and earlier actions,
// pick one action from ACTIONS in src/manager-action.js. Code narrows the list first
// (cause-based exclusions, history dedup, owner-only filtering). When one action is
// left, no model is asked. Owner-only kinds go up the chain as today. The module
// gives buildPrompt, parse, check and decide.
//
// The only model call is decide() (when more than one candidate survives narrowing),
// and it goes through local-client.js's callOnce only.
// No timers, watchers or sleep loops. opts.callOnce overrides the client (used by tests).

const { ACTIONS } = require('./manager-action.js');
const { readChain } = require('./chain.js');

// Actions that must go up the chain rather than be applied by the dev manager.
// Mirrors the pattern in src/manager-action.js: an action is owner-only if it
// appears in the chain's ownerOnlyKinds list (resolved at call time).
const OWNER_ONLY = () => {
  try {
    const chain = readChain();
    return chain && Array.isArray(chain.ownerOnlyKinds) ? chain.ownerOnlyKinds : [];
  } catch (e) {
    return [];
  }
};

// narrow(candidates, facts) -> array of allowed actions
// Filters the provided candidate list by:
//   - cause-based exclusions (needs-clarification never offers correction; blocked never offers answer)
//   - history dedup (removes actions already tried on this stall)
//   - owner-only filtering (removes actions in chain's ownerOnlyKinds)
function narrow(candidates, facts) {
  if (!Array.isArray(candidates)) return [];
  const cause = facts && typeof facts.cause === 'string' ? facts.cause : '';
  const history = Array.isArray(facts && facts.history) ? facts.history : [];
  const tried = new Set();
  for (const entry of history) {
    if (entry && typeof entry.action === 'string') tried.add(entry.action);
  }
  const ownerOnly = new Set(OWNER_ONLY());

  return candidates.filter((action) => {
    // (1) cause-based exclusion
    if (cause === 'needs-clarification' && action === 'correction') return false;
    if (cause === 'blocked' && action === 'answer') return false;
    // (2) history dedup: never re-offer an action already tried on this stall
    if (tried.has(action)) return false;
    // (3) owner-only: these go up the chain, never offered to the model
    if (ownerOnly.has(action)) return false;
    return true;
  });
}

function asText(v) {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
}

function buildPrompt(facts, codeLines, rules) {
  const allowed = narrow(ACTIONS, facts);
  const factText = asText(facts).trim();
  const codeText = asText(codeLines).trim();
  const ruleText = Array.isArray(rules) ? rules.join('\n') : String(rules || '');
  const sentText = [
    'FACTS:', factText, '',
    'CODE:', codeText, '',
    'RULES:', ruleText,
  ].join('\n');
  const prompt = [
    'A task has stalled. The cause is known. Pick ONE action from this allowed list that best resolves the stall, and explain why in one sentence.',
    'Allowed actions:',
    allowed.map((a) => `- ${a}`).join('\n'),
    '',
    'Reply with only a JSON object: {"action": "<one item from the allowed list>", "reason": "<one sentence explaining why>"}',
    'If nothing in the text fits any allowed action, answer {"action": "leave", "reason": "<one sentence explaining why leave fits best>"}.',
    '',
    sentText,
  ].join('\n');
  return { prompt, sentText, allowed };
}

function parse(reply) {
  const raw = asText(reply).trim();
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return { ok: false, reason: 'no JSON object in reply' };
  let obj;
  try { obj = JSON.parse(m[0]); } catch (e) { return { ok: false, reason: 'reply is not valid JSON' }; }
  if (!obj || typeof obj !== 'object') return { ok: false, reason: 'reply is not a JSON object' };
  const action = typeof obj.action === 'string' ? obj.action.trim() : '';
  if (!action) return { ok: false, reason: 'reply has no action' };
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
  return { ok: true, action, reason };
}

// check(parsed, allowed) -> { ok: true } | { ok: false, reason }
// Validates that the parsed action is in the allowed list that was sent to the model.
function check(parsed, allowed) {
  if (!parsed || parsed.ok !== true) {
    return { ok: false, reason: (parsed && parsed.reason) || 'nothing was parsed' };
  }
  if (!Array.isArray(allowed) || !allowed.includes(parsed.action)) {
    return { ok: false, reason: `action "${parsed.action}" is not in the allowed list sent to the model` };
  }
  return { ok: true };
}

// decide(facts, codeLines, rules, opts?) ->
//   { status: 'ok', action, reason } |
//   { status: 'failed', reason, allowed? }
//
// Narrow first. If 0 candidates survive, report failed (no model called).
// If 1 candidate survives, return it directly (no model called).
// Otherwise ask the small model via callOnce and validate the reply.
async function decide(facts, codeLines, rules, opts) {
  const { prompt, sentText, allowed } = buildPrompt(facts, codeLines, rules);

  // Zero candidates: nothing to ask the model, nothing fits.
  if (allowed.length === 0) {
    return { status: 'failed', reason: 'no action fits the narrowing rules', allowed: [] };
  }

  // Single candidate: no model needed, return it directly.
  if (allowed.length === 1) {
    return { status: 'ok', action: allowed[0], reason: 'only candidate after narrowing' };
  }

  // Multiple candidates: ask the small model.
  const o = opts && typeof opts === 'object' ? opts : {};
  const callOnce = typeof o.callOnce === 'function'
    ? o.callOnce
    : require('./local-client.js').callOnce;
  let reply;
  try {
    const r = await callOnce({
      prompt,
      think: false,
      temperature: 0.1,
      numPredict: 300,
      format: 'json',
      source: 'stall-decision',
    });
    reply = r && typeof r.response === 'string' ? r.response : '';
  } catch (e) {
    return { status: 'failed', reason: `local model call failed: ${String((e && e.message) || e).split('\n')[0]}`, allowed };
  }

  const parsed = parse(reply);
  if (!parsed.ok) return { status: 'failed', reason: parsed.reason, allowed };

  const c = check(parsed, allowed);
  if (!c.ok) return { status: 'failed', reason: c.reason, allowed };

  return { status: 'ok', action: parsed.action, reason: parsed.reason };
}

module.exports = { ACTIONS, narrow, buildPrompt, parse, check, decide, OWNER_ONLY };
