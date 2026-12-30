'use strict';

// One runner takes a stall through three small steps (cause, action, text). Each step is one
// call to a model, and each prompt is measured before the call. A prompt over the limit is never
// sent. The limit is the lane context (PINNED_NUM_CTX from gpu-capacity.js) less room for the
// reply, so a Haiku lane gets the same prompt under the same limit.
// Nothing here runs on a timer: the caller starts it when a stalled-task event arrives.

const { PINNED_NUM_CTX } = require('./gpu-capacity.js');
const { parseReply, replyKinds } = require('./question-handler.js');
const { narrow } = require('./stall-decision.js');
const correction = require('./stall-correction.js');

const REPLY_ROOM_TOKENS = 4096; // room left for the reply inside the lane context (chosen by the implementer; to be confirmed by the owner).
const PROMPT_LIMIT_TOKENS = PINNED_NUM_CTX - REPLY_ROOM_TOKENS;

const STEPS = [
  { name: 'cause', fields: ['kind', 'basis'], instruction: 'Name the kind of the stall and the basis for it. Reply with ONE JSON object and nothing else: {"kind": "...", "basis": "..."}' },
  { name: 'action', fields: ['action', 'reason'], instruction: 'Choose the ONE action that gets this stalled task moving. Reply with ONE JSON object and nothing else: {"action": "...", "reason": "one sentence"}' },
  { name: 'text', fields: ['answer', 'evidence'], instruction: 'Write the text for the chosen action and the evidence for it. Reply with ONE JSON object and nothing else: {"answer": "...", "evidence": "..."}' },
];

// The actions a small step may choose. A rewrite, a fix filed elsewhere, a pin or a lane change is the bigger model's: BIGGER sends it there.
const SMALL_ACTIONS = ['answer', 'correction', 'leave'];
const BIGGER = 'bigger';
// Stages in which the task cannot go on by itself, so 'leave' is not offered.
const STOPPED_STAGES = ['blocked', 'needs-clarification'];
// A stop on failing tests names the tests, not the fault: a small step has no way to see what the lane must do instead, so 'correction' is not offered.
const TESTS_FAILED = /executed verification failed/i;
const ACTION_MEANS = {
  answer: 'the task waits on a question, and the facts or the code below answer it',
  correction: 'the build went wrong, and the facts or the code below show what the lane must do instead',
  leave: 'the task is fine and goes on by itself',
  up: 'a higher holder or the owner must decide',
  [BIGGER]: 'the task text itself must be rewritten, another repo needs a fix, or the facts below do not settle it',
};

// about: { stage, stop, earlier: [{ action, text }] } -- the stall's stage, its stop text and the actions already tried on it.
function allowedActions(about) {
  const stage = about.stage;
  const kept = narrow(SMALL_ACTIONS, { cause: stage, history: about.earlier || [] });
  return [...kept.filter((a) => !(a === 'leave' && STOPPED_STAGES.includes(stage)) && !(a === 'correction' && TESTS_FAILED.test(String(about.stop || '')))), 'up', BIGGER];
}

// The closed list a step has to choose from, shown in its prompt: a model that never sees the list cannot reply with a word from it.
function choices(step, about, found) {
  if (step.name === 'cause') {
    const kinds = replyKinds();
    return `"kind" must be exactly one of these words, copied as written: ${[...kinds.ownerOnly, ...kinds.settled, kinds.other].join(', ')}. Only the owner decides: ${kinds.ownerOnly.join(', ')}. Use "${kinds.other}" when none fits, and say what it is in "basis".`;
  }
  if (step.name === 'action') return ['"action" must be exactly one of:', ...allowedActions(about).map((a) => `- ${a}: ${ACTION_MEANS[a]}`)].join('\n');
  return `The chosen action is "${found.action.action}". "answer" is the text for it${found.action.action === 'leave' ? ': what would make the task stall again' : ''}. Name only files and functions written below. "evidence" is one line copied exactly from the facts or the code below.`;
}

function estimateTokens(prompt) {
  return Math.ceil(String(prompt).length / 4);
}

function asText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function buildPrompt(step, facts, code, found, about = {}) {
  return [step.instruction, choices(step, about, found), 'Facts:', asText(facts), 'Code:', asText(code), 'Findings so far:', JSON.stringify(found)].join('\n');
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
  return out;
}

const letters = (s) => String(s).replace(/\\[nrt]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

// What the closed lists and the texts sent to the model allow. Throws with the reason, so the case goes to the bigger model.
function checkStep(step, out, facts, code, about, found) {
  if (step.name === 'cause') {
    const kinds = replyKinds();
    if (![...kinds.ownerOnly, ...kinds.settled, kinds.other].includes(out.kind)) throw new Error(`unknown kind "${out.kind}"`);
  }
  if (step.name === 'action') {
    if (out.action === BIGGER) throw new Error(`the model asked for the bigger read: ${out.reason}`);
    const allowed = allowedActions(about);
    if (!allowed.includes(out.action)) throw new Error(`unknown action "${out.action}" (one of ${allowed.join(', ')})`);
  }
  if (step.name === 'text' && found.action.action !== 'up') {
    const sent = letters(`${asText(facts)}\n${asText(code)}`);
    if (!letters(out.evidence) || !sent.includes(letters(out.evidence))) throw new Error('the evidence is not in the text sent to the model');
    if (found.action.action !== 'leave') {
      const checked = correction.check({ ok: true, correction: out.answer }, facts, code, (about.earlier || []).map((e) => e.text));
      if (!checked.ok) throw new Error(checked.reason);
    }
  }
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
  return { kind, action: 'answer', answer, basis: found.cause.basis, evidence, do: { action: found.action.action, text: answer, reason: found.action.reason } };
}

// Runs cause, action and text in order through the injected call(prompt). Stops at the first
// failed step, over-limit prompt or thrown call and returns { escalate: true, step, reason, found }.
// about: { stage, stop, earlier }, see allowedActions. A settled reply names its action in `do`, for the handler to carry out.
async function runSteps(facts, code, call, about = {}) {
  const found = {};
  let response;
  for (const step of STEPS) {
    const prompt = buildPrompt(step, facts, code, found, about);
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
      const out = parseStep(step, response);
      checkStep(step, out, facts, code, about, found);
      found[step.name] = out;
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

module.exports = { runSteps, estimateTokens, REPLY_ROOM_TOKENS, PROMPT_LIMIT_TOKENS, STEPS, SMALL_ACTIONS };
