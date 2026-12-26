'use strict';

// Idle meter (FF-1): busy and idle hours per lane per UTC day, with idle reasons taken from
// signals only. Busy time comes from 'attempt' rows in pipeline-history.log. On-time and idle
// reasons come from the lane state ledger (<instancesDir>/lane-state.jsonl, FF-2), with the
// current moment checked against instances/<lane>.json. Time the signals cannot explain is
// reported as unknown, never guessed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { STALE_HEARTBEAT_SECONDS } = require('./heartbeat-thresholds.js');

const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const OFFLINE_STATUSES = new Set(['offline', 'stopped']);
const REASONS = ['noWork', 'budgetHold', 'gpuWait', 'unknown'];

// Constant status -> idle reason. Any status not named here is 'unknown'. No code writes a
// budget-hold or GPU-wait heartbeat status today, so that time falls to unknown until one does.
const STATUS_IDLE_REASON = {
  idle: 'noWork',
  paused: 'budgetHold',
  budget: 'budgetHold',
  'waiting-gpu': 'gpuWait',
};

function reasonFor(status) {
  return Object.prototype.hasOwnProperty.call(STATUS_IDLE_REASON, status) ? STATUS_IDLE_REASON[status] : 'unknown';
}

function readJsonLines(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* malformed line: skip */ }
  }
  return out;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// lane -> [[startMs, endMs]] from 'attempt' rows (review passes are attempt rows too). start = at - wallMs.
function busyIntervals(historyPath) {
  const byLane = new Map();
  for (const r of readJsonLines(historyPath)) {
    if (!r || r.type !== 'attempt' || !r.lane) continue;
    const end = Date.parse(r.at);
    const wall = Number(r.wallMs);
    if (!Number.isFinite(end) || !Number.isFinite(wall) || wall < 0) continue;
    const list = byLane.get(r.lane) || [];
    list.push([end - wall, end]);
    byLane.set(r.lane, list);
  }
  return byLane;
}

// lane -> [{at, status}] sorted by time.
function ledgerByLane(instancesDir) {
  const byLane = new Map();
  for (const r of readJsonLines(path.join(instancesDir, 'lane-state.jsonl'))) {
    const at = Date.parse(r && r.at);
    if (!r || !r.lane || !Number.isFinite(at)) continue;
    const list = byLane.get(r.lane) || [];
    list.push({ at, status: r.status });
    byLane.set(r.lane, list);
  }
  for (const list of byLane.values()) list.sort((a, b) => a.at - b.at);
  return byLane;
}

// On-segments for one lane: each non-offline ledger row holds from its own time to the next row.
// The last row is open: it runs to now while the heartbeat is fresh and not offline; otherwise it
// ends at the last heartbeat (the last moment the lane was known to be alive).
function laneSegments(rows, instancesDir, lane, now) {
  const hb = readJson(path.join(instancesDir, `${lane}.json`));
  const hbAt = hb ? Date.parse(hb.lastHeartbeat) : NaN;
  const segs = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (OFFLINE_STATUSES.has(row.status)) continue;
    let end;
    if (i + 1 < rows.length) {
      end = rows[i + 1].at;
    } else {
      const fresh = Number.isFinite(hbAt) && (now - hbAt) / 1000 < STALE_HEARTBEAT_SECONDS && !OFFLINE_STATUSES.has(hb.status);
      if (fresh) end = now;
      else end = Number.isFinite(hbAt) ? Math.max(row.at, Math.min(hbAt, now)) : row.at;
    }
    segs.push({ start: row.at, end: Math.min(end, now), reason: reasonFor(row.status) });
  }
  return segs;
}

function zeroMeasure() {
  const idle = {};
  for (const k of REASONS) idle[k] = 0;
  return { onMs: 0, busyMs: 0, unknownOn: false, idle };
}

// Splits [dayStart, dayEnd) at every busy and segment edge, then classifies each piece.
// A piece before the lane's first ledger row has unknown on-time (busy time is still counted).
function measureWindow(dayStart, dayEnd, segs, busy, knownFrom) {
  const busyHere = busy.filter(([s, e]) => e > dayStart && s < dayEnd);
  const segHere = segs.filter((g) => g.end > dayStart && g.start < dayEnd);
  const points = new Set([dayStart, dayEnd]);
  const add = (t) => { if (t > dayStart && t < dayEnd) points.add(t); };
  for (const [s, e] of busyHere) { add(s); add(e); }
  for (const g of segHere) { add(g.start); add(g.end); }
  add(knownFrom);
  const pts = [...points].sort((a, b) => a - b);
  const m = zeroMeasure();
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = b - a;
    const mid = (a + b) / 2;
    const isBusy = busyHere.some(([s, e]) => mid >= s && mid < e);
    if (mid < knownFrom) {
      m.unknownOn = true;
      if (isBusy) m.busyMs += len;
      continue;
    }
    if (isBusy) { m.busyMs += len; m.onMs += len; continue; }
    const seg = segHere.find((g) => mid >= g.start && mid < g.end);
    if (!seg) continue; // not on: no busy time and no on-segment covers this piece
    m.onMs += len;
    m.idle[seg.reason] += len;
  }
  return m;
}

function toRow(lane, day, m, price) {
  const onHours = m.unknownOn ? null : m.onMs / HOUR_MS;
  const busyHours = m.busyMs / HOUR_MS;
  const idle = {};
  for (const k of REASONS) idle[k] = m.unknownOn ? null : m.idle[k] / HOUR_MS;
  const row = { lane, day, onHours, busyHours, busyShare: onHours ? busyHours / onHours : null, idle };
  if (price !== undefined) {
    row.costPerBusyHour = onHours != null && busyHours > 0 ? (price * onHours) / busyHours : null;
  }
  return row;
}

function idleMeter({ days = 7, now = Date.now(), historyPath, instancesDir, nodesPath } = {}) {
  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();
  const instDir = instancesDir || path.join(pipelineDir, 'instances');
  const histPath = historyPath || path.join(instDir, 'pipeline-history.log');
  const nodesFile = nodesPath || path.join(os.homedir(), '.local', 'state', 'agent-manager', 'nodes', 'nodes.json');
  const nodes = readJson(nodesFile) || {};
  const busy = busyIntervals(histPath);
  const ledger = ledgerByLane(instDir);
  const lanes = [...new Set([...busy.keys(), ...ledger.keys()])].sort();

  const todayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const dayStarts = [];
  for (let i = days - 1; i >= 0; i--) dayStarts.push(todayStart - i * DAY_MS);

  const out = [];
  for (const lane of lanes) {
    const lrows = ledger.get(lane) || [];
    const knownFrom = lrows.length ? lrows[0].at : Infinity;
    const segs = laneSegments(lrows, instDir, lane, now);
    const laneBusy = busy.get(lane) || [];
    const entry = Object.prototype.hasOwnProperty.call(nodes, lane) ? nodes[lane] : null;
    const price = entry && typeof entry.hourlyPrice === 'number' && Number.isFinite(entry.hourlyPrice) ? entry.hourlyPrice : undefined;

    const tot = zeroMeasure();
    for (const ds of dayStarts) {
      const de = Math.min(ds + DAY_MS, now);
      if (de <= ds) continue;
      const m = measureWindow(ds, de, segs, laneBusy, knownFrom);
      out.push(toRow(lane, new Date(ds).toISOString().slice(0, 10), m, price));
      tot.onMs += m.onMs;
      tot.busyMs += m.busyMs;
      tot.unknownOn = tot.unknownOn || m.unknownOn;
      for (const k of REASONS) tot.idle[k] += m.idle[k];
    }
    out.push(toRow(lane, 'total', tot, price));
  }
  return out;
}

module.exports = { idleMeter, STATUS_IDLE_REASON, OFFLINE_STATUSES };
