'use strict';

// stall-correction.js -- one question to the resident local model: write the text for a
// stalled lane's correction from the cause, its quote, the code lines and the acceptance
// list. The small model generates the correction; this module validates it.
//   buildPrompt(cause, quote, codeLines, acceptanceList) -> { prompt, sentText }
//   parse(reply)                                        -> { ok, correction } | { ok: false, reason }
//   check(parsed, facts, codeLines, earlier)            -> { ok } | { ok: false, reason }
//   decide(reply, facts, codeLines, lastCorrection)     -> { status: 'decided', correction } | { status: 'failed', reason }
//   ask(facts, codeLines, cause, quote, acceptanceList, lastCorrection, opts?) -> decide(...) over one callOnce() call
// The only model call is ask(), and it goes through local-client.js's callOnce only.
// No timers, watchers or sleep loops. opts.callOnce overrides the client (used by tests).

function asText(v) {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
}

function buildPrompt(cause, quote, codeLines, acceptanceList) {
  const causeText = asText(cause).trim();
  const quoteText = asText(quote).trim();
  const codeText = asText(codeLines).trim();
  const acceptanceLines = (Array.isArray(acceptanceList) ? acceptanceList : asText(acceptanceList).split('\n'))
    .map((l) => String(l).trim())
    .filter(Boolean);
  const acceptanceText = acceptanceLines.join('\n');
  const sentText = [
    'CAUSE:', causeText, '',
    'QUOTE:', quoteText, '',
    'CODE:', codeText, '',
    'ACCEPTANCE:', acceptanceText,
  ].join('\n');
  const prompt = [
    'A task has stalled. The cause is:',
    causeText,
    '',
    'The line that shows the cause:',
    quoteText,
    '',
    'The code that contains the error:',
    codeText,
    '',
    'The lane must satisfy these acceptance lines:',
    acceptanceText,
    '',
    'Write ONE correction text that fixes the error. Rules:',
    '- Name only files and functions that appear in the cause, its line or the CODE section above.',
    '- Do not tell the lane to skip, drop, ignore or remove any acceptance line or test.',
    '- Do not repeat a previous correction.',
    'Reply with only a JSON object: {"correction": "<your correction text>"}',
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
  const correction = typeof obj.correction === 'string' ? obj.correction.trim() : '';
  if (!correction) return { ok: false, reason: 'reply has no correction text' };
  return { ok: true, correction };
}

// A word that is a name and not English: a path or a file (src/a.js, a.test.js), a call (load()), a word in backticks, or an identifier with a capital inside or
// an underscore (loadRules, MAX_AGE). A plain word ("Change", "folder") is never taken for a name.
function namesIn(text) {
  const names = new Set();
  const add = (n) => { const t = n.replace(/^[./]+(?=\w)|[.,:;]+$/g, ''); if (t) names.add(t); };
  for (const m of text.matchAll(/`([^`\s]+)`/g)) add(m[1].replace(/\(.*$/, ''));
  for (const m of text.matchAll(/[\w@.-]*(?:\/[\w@.-]+)+|\b[\w-]+(?:\.[\w-]+)*\.(?:js|mjs|cjs|ts|py|sh|json|md|html|css|toml|ya?ml)\b/g)) {
    if (/\.\w+$/.test(m[0].replace(/[.,:;]+$/, '')) || m[0].split('/').length > 2) add(m[0]);   // "and/or" is not a path
  }
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\(/g)) add(m[1]);
  for (const m of text.matchAll(/(?<![\w./-])([A-Za-z$][\w$]*)(?![\w/-]|\.\w)/g)) if (/[a-z][A-Z]|\w_\w/.test(m[1])) add(m[1]);
  return [...names];
}

const isIn = (name, text) => new RegExp(`(?<![\\w$-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$-])`).test(text);

// "skip the test", "drop that acceptance line": the verb and what it is about in one clause. "Do not skip the test" is fine.
const FORBIDDEN = /\b((?:skip|drop)(?:s|ped|ping)?|(?:ignor|remov|delet|disabl)(?:e|es|ed|ing)|omit(?:s|ted|ting)?|bypass(?:es|ed|ing)?|(?:leave|leaving|comment|commenting) out)\b[^.;,\n]*?\b(tests?|acceptance|criteri(?:on|a))\b/gi;
const NEGATED = /\b(?:do not|don't|never|must not|should not|without)\s+(?:\w+\s+)?$/i;

function forbiddenIn(text) {
  for (const m of text.matchAll(FORBIDDEN)) if (!NEGATED.test(text.slice(0, m.index))) return `${m[1]} ${m[2]}`.toLowerCase();
  return null;
}

const plain = (t) => asText(t).replace(/\s+/g, ' ').trim().toLowerCase();

// earlier: the last correction, or the list of every earlier one.
function check(parsed, facts, codeLines, earlier) {
  if (!parsed || parsed.ok !== true) {
    return { ok: false, reason: (parsed && parsed.reason) || 'nothing was parsed' };
  }
  const correction = parsed.correction || '';
  const forbidden = forbiddenIn(correction);
  if (forbidden) return { ok: false, reason: `forbidden phrase: ${forbidden}` };
  if ((Array.isArray(earlier) ? earlier : [earlier]).some((e) => plain(e) && plain(e) === plain(correction))) {
    return { ok: false, reason: 'repeat of last correction' };
  }
  const allowed = `${asText(facts)}\n${asText(codeLines)}`;
  const unknown = namesIn(correction).find((n) => !isIn(n, allowed));
  return unknown ? { ok: false, reason: `unknown name: ${unknown}` } : { ok: true };
}

function decide(reply, facts, codeLines, lastCorrection) {
  const parsed = parse(reply);
  if (!parsed.ok) return { status: 'failed', reason: parsed.reason };
  const c = check(parsed, facts, codeLines, lastCorrection);
  if (!c.ok) return { status: 'failed', reason: c.reason };
  return { status: 'decided', correction: parsed.correction };
}

async function ask(facts, codeLines, cause, quote, acceptanceList, lastCorrection, opts) {
  const { prompt, sentText } = buildPrompt(cause, quote, codeLines, acceptanceList);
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
      numPredict: 500,
      format: 'json',
      source: 'stall-correction',
    });
    reply = r && typeof r.response === 'string' ? r.response : '';
  } catch (e) {
    return { status: 'failed', reason: `local model call failed: ${String((e && e.message) || e).split('\n')[0]}` };
  }
  return decide(reply, facts, codeLines, lastCorrection);
}

module.exports = { buildPrompt, parse, check, decide, ask };
