'use strict';

// Claim-repeat guard: a lane that claims the same task again and again without a result is looping (2026-12-05: grimm's lane re-claimed stale copies about every 25 seconds
// because src/loop-detector.js only skips a record that already carries a lastOutcome, and those copies had none). This module counts claims per task in a short window
// and, at the limit, moves the record to queue/blocked with a 'blocked' history entry. That is a recorded failure, so the overseer's two-failure rule (pipeline-ops
// src/overseer-park-action.js: one requeue, then a carry) takes over. Nothing here runs on a timer; the worker calls it once per claim.
//   AGENT_MANAGER_CLAIM_REPEAT_LIMIT: claims in the window that trip the guard (default 3; 0 or 'off' = guard off).
//   AGENT_MANAGER_CLAIM_REPEAT_WINDOW_MIN: the window in minutes (default 15).

const fs = require('fs');
const path = require('path');
const { find, move, update } = require('./queue-owner');
const { countTrueRepeats } = require('./revision-decision');

const DEFAULT_LIMIT = 3;
const DEFAULT_WINDOW_MIN = 15;
const MAX_TRACKED_TASKS = 500;

function limitOf(env = process.env) {
  const raw = String(env.AGENT_MANAGER_CLAIM_REPEAT_LIMIT === undefined ? '' : env.AGENT_MANAGER_CLAIM_REPEAT_LIMIT).trim().toLowerCase();
  if (raw === '0' || raw === 'off') return 0;
  const n = Number(raw);
  return raw !== '' && Number.isInteger(n) && n > 0 ? n : DEFAULT_LIMIT;
}

function windowMsOf(env = process.env) {
  const n = Number(env.AGENT_MANAGER_CLAIM_REPEAT_WINDOW_MIN);
  return (Number.isFinite(n) && n > 0 ? n : DEFAULT_WINDOW_MIN) * 60 * 1000;
}

const ledgerFile = (pipelineDir) => path.join(pipelineDir, 'queue', 'claim-ledger.json');

function readLedger(pipelineDir) {
  try {
    const d = JSON.parse(fs.readFileSync(ledgerFile(pipelineDir), 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch {
    return {};
  }
}

function writeLedger(pipelineDir, ledger) {
  const file = ledgerFile(pipelineDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger));
  fs.renameSync(tmp, file);
}

const FINISHED_REVIEW_STAGES = ['approved', 'needs-work', 'blocked'];
// node-stop-received is a node's question (src/package-intake-server.js); node-blocked is left out on purpose: it brings nothing new.
const STOP_STAGES = ['blocked', 'needs-clarification', 'prerequisite-stop', 'node-stop-received'];
// The detail the guard writes on its own blocked entry; that entry never finishes a claim.
const GUARD_DETAIL = 'claim-repeat-guard';
// A release or result record on the task (a history stage) resets the unprogressed-claim count: claims at or before the newest one no longer count.
const RESET_STAGES = ['released', 'result'];
// A blocked entry that says the agentic pass landed edits and was requeued as a continuation (src/agentic-draft-common.js): the claim made progress, so it is finished.
const CONTINUATION_RE = /requeued as continuation \d+\/\d+/;

// The task record, or null when it is missing or unreadable (the guard then counts every claim, as before).
function lookupTask(taskId, pipelineDir) {
  try {
    const loc = find(taskId, { pipelineDir });
    return loc && loc.data && typeof loc.data === 'object' ? loc : null;
  } catch {
    return null;
  }
}

// A draft's result is its implementResponse: a draft-done on a record with no draft text is an empty draft, not a finished one.
function hasDraftResult(record) {
  return typeof record.implementResponse === 'string' && record.implementResponse.trim() !== '';
}

// True when the claim made at claimStamp (ms) ended in a verdict in FINISHED_REVIEW_STAGES. History rule: lastOutcome is only written by update() when a caller
// passes opts.outcome, skips an unchanged fingerprint, and keeps just the latest outcome with no link to a claim, so it cannot say which claim ended in a verdict.
// A split draft with no implementResponse text counts, so this does not look at hasDraftResult. The guard's own blocked entry (GUARD_DETAIL) is ignored.
function endedInReviewedDraft(record, claimStamp) {
  const history = record && Array.isArray(record.history) ? record.history : null;
  if (!history || !Number.isFinite(claimStamp)) return false;
  for (const entry of history) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.detail === 'string' && entry.detail.includes(GUARD_DETAIL)) continue;
    const t = typeof entry.at === 'string' ? Date.parse(entry.at) : NaN;
    if (!Number.isFinite(t) || t < claimStamp) continue;
    if (FINISHED_REVIEW_STAGES.includes(entry.stage)) return true;
  }
  return false;
}

// What a requeue or an answer brings that is new, as a comparable text, or null when it brings nothing.
// A carry's feedback also quotes the latest stop, so only its node and model count: the same carry again is not a new try.
function resetWord(entry, lastQuestion) {
  if (entry.stage === 'needs-clarification-resolved') return `answer to: ${lastQuestion}`;
  // A corrected task text (the dashboard's amend route) is a new try; the same reason again is not.
  if (entry.stage === 'amended') {
    const reason = typeof entry.reason === 'string' ? entry.reason.replace(/\s+/g, ' ').trim() : '';
    return reason ? `amended: ${reason}` : null;
  }
  if (entry.stage !== 'requeued' || !/^manually requeued/.test(entry.note || '')) return null;
  const words = typeof entry.requeueFeedback === 'string' ? entry.requeueFeedback.replace(/\s+/g, ' ').trim() : '';
  if (!words) return null;
  const carry = words.match(/Carried to node \S+ on \S+/);
  return `requeue: ${carry ? carry[0] : words}`;
}

// The claim stamps whose claim ended in a finished draft or a completed review. Each history entry belongs to the latest claim at or before its timestamp.
// A completed review is an outcome entry after a review-started in the same claim; an outcome with no review-started before it is a sweep's, not a review's.
// The newest claim is never finished: its own work has not happened yet.
function finishedStamps(stamps, record) {
  const done = new Set();
  const history = record && Array.isArray(record.history) ? record.history : null;
  if (!history || !stamps.length) return done;
  const sorted = stamps.slice().sort((a, b) => a - b);
  let seg = -1;
  let reviewOpen = false;
  let stopSeen = false;
  let lastQuestion = '';
  const seenWords = new Set();
  let managerRewrite = false; // a manager's rewrite is on its way: src/manager-action.js records the old text before the amend route writes 'amended'
  for (const entry of history) {
    const t = entry && typeof entry.at === 'string' ? Date.parse(entry.at) : NaN;
    if (!Number.isFinite(t)) continue;
    // The guard's own blocked entry never finishes a claim: it is the guard's record of a trip, not the claim's outcome.
    if (typeof entry.detail === 'string' && entry.detail.includes(GUARD_DETAIL)) continue;
    // Words are remembered from the whole history, claims outside the window included, so a slow loop does not count as new each time.
    if (STOP_STAGES.includes(entry.stage) && entry.stage !== 'blocked') lastQuestion = typeof entry.detail === 'string' ? entry.detail.trim() : '';
    if (entry.stage === 'manager-action-rewrite-old') managerRewrite = true;
    if (entry.stage === 'manager-action-refused' || entry.stage === 'manager-action-error') managerRewrite = false;
    let word = resetWord(entry, lastQuestion);
    // A manager words its reason anew each time, so its rewrites share one word: the first counts as a new try, later ones do not. An operator's correction counts by its own words.
    if (entry.stage === 'amended') {
      if (managerRewrite && word) word = 'amended: by a manager';
      managerRewrite = false;
    }
    const isNew = word !== null && !seenWords.has(word);
    if (isNew) seenWords.add(word);
    let i = -1;
    for (let k = 0; k < sorted.length; k += 1) if (sorted[k] <= t) i = k;
    if (i < 0) continue;
    if (i !== seg) {
      seg = i;
      reviewOpen = false;
    }
    const stage = entry.stage;
    if (stage === 'review-started') {
      reviewOpen = true;
    } else if (FINISHED_REVIEW_STAGES.includes(stage) && reviewOpen) {
      done.add(sorted[i]);
      reviewOpen = false;
    } else if (stage === 'requeued' && reviewOpen && /^review rejection/.test(typeof entry.detail === 'string' ? entry.detail : '')) {
      // A review that rejected the draft and requeued it (src/reject-retry-check.js) is a completed review: the claim had a result, although the draft text is cleared.
      done.add(sorted[i]);
      reviewOpen = false;
    } else if (stage === 'draft-done' && hasDraftResult(record)) {
      done.add(sorted[i]);
    } else if (stage === 'blocked' && CONTINUATION_RE.test(typeof entry.detail === 'string' ? entry.detail : '')) {
      // An agentic pass that landed edits and was requeued as a continuation made progress: its claim is finished.
      done.add(sorted[i]);
    } else if (stage === 'script-handler-done') {
      // A question's script handler that ran to the end is the claim's result, even when no draft came of it. A failed handler (script-handler-failed) is not listed here, so its claim still counts.
      done.add(sorted[i]);
    }
    if (STOP_STAGES.includes(stage)) stopSeen = true;
    // Words not seen before on this task, after a recorded stop, start the count again: every earlier claim is finished.
    // The note "manually requeued" proves nothing by itself: the overseer and the hub worker use the same route.
    if (isNew && stopSeen) {
      for (let k = 0; k <= i; k += 1) done.add(sorted[k]);
      stopSeen = false;
    }
  }
  done.delete(sorted[sorted.length - 1]);
  return done;
}

// The time of the newest release or result record on the task, or -Infinity when there is none.
function lastResetAt(record) {
  const history = record && Array.isArray(record.history) ? record.history : [];
  let at = -Infinity;
  for (const entry of history) {
    if (!entry || !RESET_STAGES.includes(entry.stage)) continue;
    const t = typeof entry.at === 'string' ? Date.parse(entry.at) : NaN;
    if (Number.isFinite(t) && t > at) at = t;
  }
  return at;
}

// Records one claim of taskId. -> { trip, count, limit }. A trip moves the record to blocked (best effort: a failed move never throws) and clears the task's count.
function noteClaim(taskId, opts = {}) {
  const pipelineDir = opts.pipelineDir || process.env.AGENT_MANAGER_PIPELINE_DIR || process.cwd();
  const env = opts.env || process.env;
  const now = opts.now === undefined ? Date.now() : opts.now;
  // The claim record's id for the block reason; a caller that has none gets one built from the task and the claim time.
  const claimId = opts.claimId || `${taskId}@${new Date(now).toISOString()}`;
  const limit = limitOf(env);
  if (limit === 0) return { trip: false, count: 0, limit };
  const windowMs = windowMsOf(env);

  const ledger = readLedger(pipelineDir);
  const kept = {};
  for (const [id, stamps] of Object.entries(ledger)) {
    const live = (Array.isArray(stamps) ? stamps : []).filter((t) => Number.isFinite(t) && now - t < windowMs);
    if (live.length) kept[id] = live;
  }
  const stamps = (kept[taskId] || []).concat(now);
  kept[taskId] = stamps;
  const loc = lookupTask(taskId, pipelineDir);
  const done = finishedStamps(stamps, loc && loc.data);
  const resetAt = lastResetAt(loc && loc.data);
  const count = stamps.filter((t) => t > resetAt && !done.has(t)).length;
  const trip = count >= limit;
  if (trip) delete kept[taskId];
  const ids = Object.keys(kept);
  if (ids.length > MAX_TRACKED_TASKS) for (const id of ids.slice(0, ids.length - MAX_TRACKED_TASKS)) delete kept[id];
  try { writeLedger(pipelineDir, kept); } catch { /* the guard must never stop a lane by itself */ }

  if (trip) {
    const detail = `claim-repeat-guard: claim ${claimId} had no result (3 claims in 15 min)`;
    try {
      if (loc) {
        const at = new Date(now).toISOString();
        const history = (Array.isArray(loc.data.history) ? loc.data.history : []).concat({ stage: 'blocked', at, detail });
        update(taskId, { status: 'blocked', blockedReason: detail, history }, { pipelineDir });
        move(taskId, 'blocked', { pipelineDir });
      }
      fs.appendFileSync(path.join(pipelineDir, 'queue', 'loop-notices.jsonl'), JSON.stringify({ type: 'claim-repeat', taskId, count, reason: detail, at: new Date(now).toISOString() }) + '\n');
    } catch { /* best effort: the skip below still stops this claim */ }
  }
  return { trip, count, limit };
}

module.exports = { noteClaim, endedInReviewedDraft, limitOf, countTrueRepeats, DEFAULT_LIMIT, DEFAULT_WINDOW_MIN };

// CLI: node src/claim-repeat-guard.js <id>   exit 3 = tripped (skip the claim), 0 = proceed, 2 = usage or read error.
if (require.main === module) {
  const id = process.argv[2];
  if (!id) {
    console.error('usage: node src/claim-repeat-guard.js <id>');
    process.exit(2);
  }
  try {
    process.exit(noteClaim(id).trip ? 3 : 0);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
