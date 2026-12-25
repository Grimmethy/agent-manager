'use strict';
// Rate-limit classifier and one-time sweep for parked plan-limit tasks (step 1 of 3).
// Standalone: no model client, no network, no port 11434. Callers are added in a later step.
//
// parseRateLimit({ status, body, now }) -> { limited, resetsAt, window, message }
//   limited is true only for status 429 with body.error === 'plan-limit'.
//   resetsAt is an ISO string only when it is a string that parses to a time after now; otherwise null.
//
// sweepParkedPlanLimit({ queueDir, now }) -> { matched: [id], unmatched: [{ id, reason }] }
//   One-time, idempotent. Moves needs-clarification tasks whose STRUCTURED stored error (task.error = { status, body })
//   classifies as a plan-limit 429 into the draft step, setting stage 'draft' and draftWait. Never archives or deletes,
//   never changes draftFailureCount. Anything it cannot read or classify is reported in unmatched with a reason and left alone.

const fs = require('fs');
const path = require('path');

function toMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseRateLimit(input) {
  const notLimited = { limited: false, resetsAt: null, window: null, message: null };
  if (!isObject(input)) return notLimited;
  const { status, body, now } = input;
  if (status !== 429 || !isObject(body) || body.error !== 'plan-limit') return notLimited;

  let resetsAt = null;
  if (typeof body.resetsAt === 'string') {
    const ms = Date.parse(body.resetsAt);
    if (Number.isFinite(ms) && ms > toMs(now)) resetsAt = new Date(ms).toISOString();
  }
  return {
    limited: true,
    resetsAt,
    window: typeof body.window === 'string' ? body.window : null,
    message: typeof body.message === 'string' ? body.message : null,
  };
}

function sweepParkedPlanLimit({ queueDir, now } = {}) {
  if (typeof queueDir !== 'string' || !queueDir) throw new Error('sweepParkedPlanLimit: queueDir is required');
  const nowMs = toMs(now);
  const nowIso = new Date(nowMs).toISOString();
  const result = { matched: [], unmatched: [] };
  const srcDir = path.join(queueDir, 'needs-clarification');
  const dstDir = path.join(queueDir, 'pending');
  if (!fs.existsSync(srcDir)) return result;

  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.json')).sort();
  for (const file of files) {
    const srcPath = path.join(srcDir, file);
    const fallbackId = file.replace(/\.json$/, '');
    let task;
    try {
      task = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
    } catch (e) {
      result.unmatched.push({ id: fallbackId, reason: `unreadable task file: ${e.message}` });
      continue;
    }
    if (!isObject(task)) {
      result.unmatched.push({ id: fallbackId, reason: 'task file is not a JSON object' });
      continue;
    }
    const id = task.id || fallbackId;
    const err = task.error;
    if (!isObject(err)) {
      result.unmatched.push({ id, reason: 'no structured error record (status/body) to classify' });
      continue;
    }
    const r = parseRateLimit({ status: err.status, body: err.body, now: nowMs });
    if (!r.limited) {
      result.unmatched.push({ id, reason: 'stored error is not a plan-limit 429' });
      continue;
    }

    const movedFrom = 'needs-clarification';
    const moved = {
      ...task,
      stage: 'draft',
      draftWait: {
        reason: 'plan-limit',
        window: r.window,
        resetsAt: r.resetsAt,
        since: nowIso,
        message: r.message,
        movedFrom,
      },
      history: Array.isArray(task.history) ? task.history.slice() : [],
    };
    moved.history.push({
      stage: 'released-plan-limit',
      at: nowIso,
      detail: `moved from ${movedFrom} to draft: stored error is a plan-limit HTTP 429`,
    });
    fs.mkdirSync(dstDir, { recursive: true });
    const dstPath = path.join(dstDir, file);
    fs.writeFileSync(dstPath, JSON.stringify(moved, null, 2));
    fs.unlinkSync(srcPath);
    result.matched.push(id);
  }
  return result;
}

module.exports = { parseRateLimit, sweepParkedPlanLimit };
