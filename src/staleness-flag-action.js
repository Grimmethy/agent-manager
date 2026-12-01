'use strict';

// staleness-flag-action.js -- acts on high-confidence staleness findings from
// staleness-audit-signals.js / staleness-audit.js. For a candidate classified as
// 'already-implemented' with sufficient confidence, this module returns a closure
// action that parks the original task (or records a would-park row in dry-run).
//
// Mode: AGENT_MANAGER_STALENESS_FLAG_ACTION = off | dry-run | on, default dry-run.
//   dry-run -> writes a would-park row to closures.jsonl and returns { closed: false }.
//   on      -> writes a parked row to closures.jsonl and returns { closed: true }
//              (the caller should then move/archive the task).
//   off     -> returns a no-op that returns { closed: false, reason: 'mode off' }.
//
// Only 'already-implemented' with confidence >= 0.8 triggers closure.
// 'invalid-premise' never triggers closure (the premise may be wrong; a human
// should inspect). 'duplicate-of', 'fabrication-repeat', 'retries-exhausted',
// 'decompose-loop' all return { closed: false } -- these need human review.

const fs = require('fs');
const path = require('path');

const LEDGER = 'closures.jsonl';
const MIN_CONFIDENCE = 0.8;

function mode(env = process.env) {
  const m = String(env.AGENT_MANAGER_STALENESS_FLAG_ACTION || '').trim().toLowerCase();
  return m === 'off' || m === 'on' ? m : 'dry-run';
}

// Compute a numeric confidence from the audit result's confidence field.
// Accepts: 'high' -> 0.95, 'medium' -> 0.6, 'low' -> 0.3, or a number directly.
function confidenceNum(confidence) {
  if (typeof confidence === 'number') return confidence;
  switch (String(confidence || '').toLowerCase()) {
    case 'high': return 0.95;
    case 'medium': return 0.6;
    case 'low': return 0.3;
    default: return 0;
  }
}

// Pure: decide whether this audit result should be acted on.
// -> { shouldClose: boolean, reason }
function decide(auditResult) {
  const { signal, confidence, evidenceLine, evidence, disposition } = auditResult || {};

  if (!signal) return { shouldClose: false, reason: 'no signal in audit result' };

  // Only 'already-implemented' triggers closure. 'invalid-premise' must NOT.
  if (signal !== 'already-implemented') {
    return { shouldClose: false, reason: `signal '${signal}' does not trigger closure` };
  }

  const conf = confidenceNum(confidence);
  if (conf < MIN_CONFIDENCE) {
    return { shouldClose: false, reason: `confidence ${conf} below threshold ${MIN_CONFIDENCE}` };
  }

  // Preserve the primary evidence line (first item in evidence array, or the
  // explicit evidenceLine field if provided).
  const evidenceLinePreserved = evidenceLine || (Array.isArray(evidence) && evidence[0]) || '';

  return {
    shouldClose: true,
    reason: `already-implemented (${confidence}) -- ${evidenceLinePreserved || 'no evidence line'}`,
    evidenceLine: evidenceLinePreserved,
    disposition: disposition || 'retire',
  };
}

// The whole action for one audit result. Never throws.
// -> null when nothing applies (mode off, decide says no), else
//    { mode, closed, evidenceLine, reason, signal, confidence }
function actOnStaleness(auditResult, { env = process.env, instancesDir } = {}) {
  const m = mode(env);
  if (m === 'off') return null;

  const d = decide(auditResult);
  if (!d.shouldClose) {
    return { mode: m, closed: false, reason: d.reason, signal: auditResult.signal, evidenceLine: null };
  }

  const now = new Date().toISOString();
  const record = {
    at: now,
    signal: auditResult.signal,
    confidence: auditResult.confidence,
    evidenceLine: d.evidenceLine,
    disposition: d.disposition,
    mode: m,
    action: m === 'on' ? 'parked' : 'would-park',
    reason: d.reason,
  };

  // Write to ledger (best-effort).
  try {
    const dir = instancesDir || env.AGENT_MANAGER_INSTANCES_DIR || path.join(process.cwd(), 'instances');
    const file = path.join(dir, LEDGER);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(record) + '\n');
  } catch (_) { /* ledger is best-effort */ }

  return {
    mode: m,
    closed: m === 'on',
    signal: auditResult.signal,
    confidence: auditResult.confidence,
    evidenceLine: d.evidenceLine,
    reason: d.reason,
  };
}

module.exports = { actOnStaleness, decide, mode, confidenceNum, LEDGER, MIN_CONFIDENCE };
