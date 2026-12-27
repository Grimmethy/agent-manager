'use strict';

// stall-cause.js -- one question to the resident local model: which cause from a closed
// list explains a stall, and which line of the text sent to it shows that cause.
//   buildPrompt(facts, codeLines, rules) -> { prompt, sentText }
//   parse(reply)                         -> { ok, cause, quote } | { ok: false, reason }
//   check(parsed, sentText)              -> { ok } | { ok: false, reason }
//   decide(reply, sentText)              -> { status: 'decided', cause, quote } | { status: 'failed', reason }
//   classify(facts, codeLines, rules, opts?) -> decide(...) over one callOnce() call
// The only model call is classify(), and it goes through local-client.js's callOnce only.
// No timers, watchers or sleep loops. opts.callOnce overrides the client (used by tests).

const CAUSES = [
  'draft wrong',
  'request wrong or contradicts itself',
  'reviewer or gate wrong',
  'missing prerequisite',
  'lane or sandbox fault',
  'needs the owner',
  'cannot tell',
];

const MAX_RULE_LINES = 12;

function asText(v) {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
}

function buildPrompt(facts, codeLines, rules) {
  const factText = asText(facts).trim();
  const codeText = asText(codeLines).trim();
  const ruleLines = (Array.isArray(rules) ? rules : asText(rules).split('\n'))
    .map((l) => String(l).trim())
    .filter(Boolean)
    .slice(0, MAX_RULE_LINES);
  const sentText = [
    'FACTS:', factText, '',
    'CODE:', codeText, '',
    'RULES:', ruleLines.join('\n'),
  ].join('\n');
  const prompt = [
    'A task has stalled. Name the one cause that explains the stall, from this list only:',
    CAUSES.map((c) => `- ${c}`).join('\n'),
    '',
    'Reply with only a JSON object: {"cause": "<one item from the list>", "quote": "<a line copied exactly from the FACTS, CODE or RULES text below that shows the cause>"}',
    'If nothing in the text shows a cause, answer {"cause": "cannot tell", "quote": "<any line copied exactly from the text>"}.',
    '',
    sentText,
  ].join('\n');
  return { prompt, sentText };
}

function parse(reply) {
  const raw = asText(reply).trim();
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return { ok: false, reason: 'no JSON object in reply' };
  let obj;
  try { obj = JSON.parse(m[0]); } catch (e) { return { ok: false, reason: 'reply is not valid JSON' }; }
  if (!obj || typeof obj !== 'object') return { ok: false, reason: 'reply is not a JSON object' };
  const cause = typeof obj.cause === 'string' ? obj.cause.trim() : '';
  if (!CAUSES.includes(cause)) {
    return { ok: false, reason: `cause is not in the closed list: ${JSON.stringify(cause)}` };
  }
  const quote = typeof obj.quote === 'string' ? obj.quote.trim() : '';
  if (!quote) return { ok: false, reason: 'reply has no quoted line' };
  return { ok: true, cause, quote };
}

function check(parsed, sentText) {
  if (!parsed || parsed.ok !== true) {
    return { ok: false, reason: (parsed && parsed.reason) || 'nothing was parsed' };
  }
  if (!parsed.quote || !asText(sentText).includes(parsed.quote)) {
    return { ok: false, reason: 'quote is not in the text sent to the model' };
  }
  return { ok: true };
}

// The step's verdict. Anything other than a decided cause -- cannot tell, a parse failure,
// or a quote not found in the sent text -- is 'failed', so the bigger model takes the case.
function decide(reply, sentText) {
  const parsed = parse(reply);
  if (!parsed.ok) return { status: 'failed', reason: parsed.reason };
  const c = check(parsed, sentText);
  if (!c.ok) return { status: 'failed', reason: c.reason, cause: parsed.cause, quote: parsed.quote };
  if (parsed.cause === 'cannot tell') {
    return { status: 'failed', reason: 'model answered cannot tell', cause: parsed.cause, quote: parsed.quote };
  }
  return { status: 'decided', cause: parsed.cause, quote: parsed.quote };
}

async function classify(facts, codeLines, rules, opts) {
  const { prompt, sentText } = buildPrompt(facts, codeLines, rules);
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
      source: 'stall-cause',
    });
    reply = r && typeof r.response === 'string' ? r.response : '';
  } catch (e) {
    return { status: 'failed', reason: `local model call failed: ${String((e && e.message) || e).split('\n')[0]}` };
  }
  return decide(reply, sentText);
}

module.exports = { CAUSES, buildPrompt, parse, check, decide, classify };
