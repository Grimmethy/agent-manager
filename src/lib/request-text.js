'use strict';

// The request as a drafter reads it. A task filed as a structured record (a digest's list of findings, a candidate with its
// files) has no rawText, and its JSON was cut at 4000 characters: the drafter saw 3 of 12 findings and split only those,
// and review, which reads it all, refused the split. The code excerpts are what get shortened here, never the list itself.

const LIMIT = 16000;
const CODE_CAPS = [4000, 2000, 1000, 500, 250, 0];
const CODE_KEYS = new Set(['content', 'snippet', 'enclosingCode']);

// The whole context as JSON. fetchedFiles goes last, so the words of the request come before file text.
function requestJson(ctx) {
  if (!ctx || typeof ctx !== 'object') return JSON.stringify(ctx) || '';
  const { fetchedFiles, ...rest } = ctx;
  const ordered = fetchedFiles === undefined ? rest : { ...rest, fetchedFiles };
  let out = JSON.stringify(ordered);
  for (const cap of CODE_CAPS) {
    if (out.length <= LIMIT) return out;
    out = JSON.stringify(ordered, (key, v) => (CODE_KEYS.has(key) && typeof v === 'string' && v.length > cap ? `${v.slice(0, cap)}...[cut]` : v));
  }
  return out.length > LIMIT ? `${out.slice(0, LIMIT)}\n...[truncated]` : out;
}

// The task's own words when it has them (whole, as before), else the context above.
function requestText(ctx) {
  return (ctx && ctx.rawText) || requestJson(ctx);
}

module.exports = { requestText, requestJson, LIMIT };
