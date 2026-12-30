'use strict';

// grounding-correction.js -- one correction attempt before a draft is blocked for ungrounded citations.
const { isForgePause } = require('../gpu-guard.js');

// Owner 2026-12-20: keep the grounding check strict (a dotted name such as `mock.timers` stays flagged when neither it nor its
// final segment is in the fetched files) but make the block recoverable: tell the model exactly which cited names are
// ungrounded, ask it to remove them or ground them in the fetched content, re-run the check, block only a still-ungrounded revision.

// The backticked names a verdict complains about. verdict.ungrounded is [{ kind, detail }] where detail starts
// "the draft cites `name`, but ..."; a model-check verdict has no list, so fall back to the backticked names in its reason.
function ungroundedNames(verdict) {
  const out = [];
  const add = (s) => { if (s && !out.includes(s)) out.push(s); };
  const list = verdict && Array.isArray(verdict.ungrounded) ? verdict.ungrounded : [];
  const quoted = (text) => [...String(text || '').matchAll(/`([^`\n]{1,120})`/g)].map((m) => m[1]);
  if (list.length) for (const u of list) add(quoted(u && u.detail)[0]);
  else quoted(verdict && verdict.reason).forEach(add);
  return out.slice(0, 12);
}

function buildGroundingCorrectionPrompt(draft, names, reason) {
  return [
    'Your draft below was checked against the real fetched file content and these cited names are NOT in it:',
    ...names.map((n) => `- \`${n}\``),
    reason ? `\nChecker detail: ${String(reason).slice(0, 400)}` : '',
    '',
    'For each name, either REMOVE the claim that depends on it, or GROUND it: cite it only if it appears in the fetched content, and quote the real line it appears in.',
    'Keep everything else in the draft unchanged and keep the same answer format. Return the corrected draft ONLY, with no commentary.',
    '', 'DRAFT:', String(draft || '').slice(0, 9000),
  ].filter((l) => l !== null).join('\n');
}

// callModel(prompt) -> { response, degenerate }; recheck(text) -> grounding verdict; keepsShape(text) -> bool.
// Returns { verdict, revised } -- revised is the corrected text when the model returned a usable one, else null
// (then verdict is the original one: the single block message is unchanged).
async function attemptGroundingCorrection(draft, verdict, { callModel, recheck, keepsShape = () => true }) {
  const names = ungroundedNames(verdict);
  if (!names.length || typeof callModel !== 'function') return { verdict, revised: null };
  let result;
  try { result = await callModel(buildGroundingCorrectionPrompt(draft, names, verdict.reason)); } catch (e) {
    if (isForgePause(e)) throw e;   // the GPU is held by a Forge: not a failed correction
    return { verdict, revised: null };
  }
  const revised = result && !result.degenerate ? String(result.response || '').trim() : '';
  if (!revised || !keepsShape(revised)) return { verdict, revised: null };
  const again = await recheck(revised);
  return { verdict: again || verdict, revised };
}

module.exports = { ungroundedNames, buildGroundingCorrectionPrompt, attemptGroundingCorrection };
