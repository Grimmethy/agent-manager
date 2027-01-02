'use strict';
// Pure plan-limit classifier for Ollama HTTP 429 responses. No timers, no filesystem
// access, no process spawns. It never logs or returns the response body.

const PLAN_LIMIT_ERROR = 'plan-limit';
const OTHER = Object.freeze({ kind: 'OTHER' });

// httpError() in src/ollama-http.js builds the message as `Ollama HTTP <status>: <body>`,
// so the JSON body is the span from the first '{' to the last '}' of that text.
function extractJsonObject(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (_) {
    return null;
  }
}

// Returns { kind: 'QUOTA_WAIT', deferUntil } only for a 429 whose JSON body has
// error 'plan-limit' and a parseable resetsAt after nowMs. Everything else is OTHER.
function classifyPlanLimit(text, nowMs) {
  if (typeof text !== 'string' || !Number.isFinite(nowMs)) return { ...OTHER };
  if (!/\b429\b/.test(text)) return { ...OTHER };
  const body = extractJsonObject(text);
  if (!body || typeof body !== 'object' || body.error !== PLAN_LIMIT_ERROR) return { ...OTHER };
  if (typeof body.resetsAt !== 'string') return { ...OTHER };
  const parsed = Date.parse(body.resetsAt);
  if (!Number.isFinite(parsed) || parsed <= nowMs) return { ...OTHER };
  return { kind: 'QUOTA_WAIT', deferUntil: new Date(parsed).toISOString() };
}

// True only when task.deferUntil parses to a number greater than nowMs.
function isDeferred(task, nowMs) {
  const n = Date.parse(task && task.deferUntil);
  return Number.isFinite(n) && Number.isFinite(nowMs) && n > nowMs;
}

module.exports = { classifyPlanLimit, isDeferred };
