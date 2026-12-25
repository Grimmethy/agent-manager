'use strict';

// Append-only stage event log for the draft, review and apply stages.
// Each call to append() writes one JSON line; earlier lines are never rewritten
// or truncated. finalEvents() reads the log on demand. No timers, no polling.

const fs = require('fs');
const path = require('path');

const STAGES = ['draft', 'review', 'apply'];
const PHASES = ['start', 'progress', 'final'];

const LOG_PATH = path.resolve(__dirname, '..', '..', 'instances', 'stage-events.log');

// Event shape: { taskId, stage, phase, workerId, seq, ts }
// Invalid stage or phase throws; the caller supplies seq; ts defaults to now.
function append(event) {
  if (!event || typeof event !== 'object') {
    throw new TypeError('stage event must be an object');
  }
  if (!STAGES.includes(event.stage)) {
    throw new TypeError(`invalid stage: ${event.stage}`);
  }
  if (!PHASES.includes(event.phase)) {
    throw new TypeError(`invalid phase: ${event.phase}`);
  }
  const record = { ...event, ts: event.ts ?? new Date().toISOString() };
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  fs.appendFileSync(LOG_PATH, `${JSON.stringify(record)}\n`);
  return record;
}

// Returns final events for one task and stage, sorted ascending by seq.
// A missing log yields []. Blank or unparseable lines (e.g. a partial
// trailing line from a crash) are skipped.
function finalEvents(taskId, stage) {
  let text;
  try {
    text = fs.readFileSync(LOG_PATH, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev && ev.phase === 'final' && ev.taskId === taskId && ev.stage === stage) {
      out.push(ev);
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

module.exports = { append, finalEvents, LOG_PATH, STAGES, PHASES };
