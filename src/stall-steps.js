'use strict';

// One runner takes a stall through three small steps (cause, action, text). Each step is one
// call to a model, and each prompt is measured before the call. A prompt over the limit is never
// sent. The limit is the lane context (PINNED_NUM_CTX from gpu-capacity.js) less room for the
// reply, so a Haiku lane gets the same prompt under the same limit.
// Nothing here runs on a timer: the caller starts it when a stalled-task event arrives.

const { PINNED_NUM_CTX } = require('./gpu-capacity.js');
const { parseReply } = require('./question-handler.js');

const REPLY_ROOM_TOKENS = 4096; // room left for the reply inside the lane context (chosen by the implementer; to be confirmed by the owner).
const PROMPT_LIMIT_TOKENS = PINNED_NUM_CTX - REPLY_ROOM_TOKENS;

const STEPS = [
  { name: 'cause', fields: ['kind', 'basis'], instruction: 'Name the kind of the stall and the basis for it. Reply with ONE JSON object and nothing else: {"kind": "...", "basis": "..."}' },
  { name: 'action', fields: ['action', 'reason'], instruction: 'Decide the action: "answer" when the stall can be settled here, or "up" when a higher holder must decide. Reply with ONE JSON object and nothing else: {"action": "answer" or "up", "reason": "..."}' },
  { name: 'text', fields: ['answer', 'evidence'], instruction: 'Write the answer (or the recommendation when the action is "up") and the evidence for it. Reply with ONE JSON object and nothing else: {"answer": "...", "evidence": "..."}' },
];

function estimateTokens(prompt) {
  return Math.ceil(String(prompt).length / 4);
}

function asText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function buildPrompt(step, facts, code, found) {
  return [step.instruction, 'Facts:', asText(facts), 'Code:', asText(code), 'Findings so far:', JSON.stringify(found)].join('\n');
}

function parseStep(step, response) {
  const s = String(response || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('the reply held no JSON object');
  const obj = JSON.parse(s.slice(start, end + 1));
  const out = {};
  for (const field of step.fields) {
    const value = typeof obj[field] === 'string' ? obj[field].trim() : '';
    if (!value) throw new Error(`the reply has no "${field}"`);
    out[field] = value;
  }
  if (step.name === 'action' && out.action !== 'answer' && out.action !== 'up') {
    throw new Error(`unknown action "${out.action}" (one of answer, up)`);
  }
  return out;
}

// reply: the raw text of the failed step; absent when no call was made or the call threw.
function escalate(step, reason, found, reply) {
  return { escalate: true, step, reason, found: { ...found }, ...(typeof reply === 'string' ? { reply } : {}) };
}

// Builds the one reply the question handler's parser reads from the three step results.
function combine(found) {
  const kind = found.cause.kind;
  const { answer, evidence } = found.text;
  if (found.action.action === 'up') {
    return { kind, action: 'up', reason: found.action.reason, recommendation: answer, evidence };
  }
  return { kind, action: 'answer', answer, basis: found.cause.basis, evidence, do: null };
}

// Runs cause, action and text in order through the injected call(prompt). Stops at the first
// failed step, over-limit prompt or thrown call and returns { escalate: true, step, reason, found }.
async function runSteps(facts, code, call) {
  const found = {};
  let response;
  for (const step of STEPS) {
    const prompt = buildPrompt(step, facts, code, found);
    const tokens = estimateTokens(prompt);
    if (tokens > PROMPT_LIMIT_TOKENS) {
      return escalate(step.name, `prompt over limit (${tokens} > ${PROMPT_LIMIT_TOKENS} tokens)`, found);
    }
    let raw;
    try {
      raw = await call(prompt);
    } catch (err) {
      return escalate(step.name, `call threw: ${err.message}`, found);
    }
    response = raw && typeof raw === 'object' ? raw.response : raw;
    try {
      found[step.name] = parseStep(step, response);
    } catch (err) {
      return escalate(step.name, err.message, found, response);
    }
  }
  try {
    return parseReply(JSON.stringify(combine(found)), false, true);
  } catch (err) {
    return escalate('combine', err.message, found, response);
  }
}

module.exports = { runSteps, estimateTokens, REPLY_ROOM_TOKENS, PROMPT_LIMIT_TOKENS, STEPS };
