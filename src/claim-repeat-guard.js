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

// Records one claim of taskId. -> { trip, count, limit }. A trip moves the record to blocked (best effort: a failed move never throws) and clears the task's count.
function noteClaim(taskId, opts = {}) {
  const pipelineDir = opts.pipelineDir || process.env.AGENT_MANAGER_PIPELINE_DIR || process.cwd();
  const env = opts.env || process.env;
  const now = opts.now === undefined ? Date.now() : opts.now;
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
  const count = stamps.length;
  const trip = count >= limit;
  if (trip) delete kept[taskId];
  const ids = Object.keys(kept);
  if (ids.length > MAX_TRACKED_TASKS) for (const id of ids.slice(0, ids.length - MAX_TRACKED_TASKS)) delete kept[id];
  try { writeLedger(pipelineDir, kept); } catch { /* the guard must never stop a lane by itself */ }

  if (trip) {
    const detail = `claimed ${count} times in ${Math.round(windowMs / 60000)} minutes with no result (claim-repeat-guard)`;
    try {
      const loc = find(taskId, { pipelineDir });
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

module.exports = { noteClaim, limitOf, DEFAULT_LIMIT, DEFAULT_WINDOW_MIN };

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
