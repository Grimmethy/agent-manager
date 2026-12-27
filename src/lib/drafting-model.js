'use strict';

// drafting-model.js -- the Failures tab grouped by the lane model that DRAFTED each piece (Feature Forge 'A Failures tab on the dashboard', FF-5).
// Owner 2026-12-10: Haiku runs with no turn cap since then and every implement run records turns_used, so "does uncapped Haiku pass first time more often,
// and what does it cost in turns?" needs an answer by drafting model, with a date filter to compare before and after. Read-only, no timer, no model call,
// no new store: it reads the task records (as FF-3's grill-model.js does), the friction ledger carry rows, and model-stats.db (table model_calls, stage
// 'implement', column turns_used; the task's own implementTurns is the fallback when the database cannot be read).
//
//   drafting model   the model of the piece's FIRST implement call in model_calls (earliest started_at), as a lane label: claude-haiku-* = 'Haiku', claude-sonnet-*
//                    = 'Sonnet', claude-opus-* = 'Opus', ornith* = 'local ornith', any other local model 'local <name>'. Database unreadable: the model on the
//                    task's implementTurns, else 'unknown'. A task with no implement call is not a drafted piece (a hand-carry record is not counted).
//   pieces           every task (a hub parent whose pieces are records is left out) with a drafting model and any history entry in the window; its outcome
//                    buckets are pieceOutcome of src/lib/grill-model.js (clean first pass, failed then passed, carried by hand / Sonnet / Opus, not yet built).
//   turns            per lane model: the implement runs that STARTED in the window (that run's own model): runs, median and maximum turns_used.

const fs = require('fs');
const { pieceOutcome } = require('./grill-model');

const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
const UNKNOWN = 'unknown';

function draftingLabel(model) {
  const m = String(model || '').trim().toLowerCase();
  if (!m) return UNKNOWN;
  if (/^claude-haiku/.test(m)) return 'Haiku';
  if (/^claude-sonnet/.test(m)) return 'Sonnet';
  if (/^claude-opus/.test(m)) return 'Opus';
  if (/^ornith/.test(m)) return 'local ornith';
  return `local ${m.split(':')[0]}`;
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : Math.round(((s[mid - 1] + s[mid]) / 2) * 10) / 10;
}

// The implement-stage rows of model-stats.db: { ok: true, calls: [{ taskId, model, startedAt, turnsUsed }] } or { ok: false, reason } (missing file, unreadable
// database, no model_calls table or turns_used column). Read-only open; never throws.
function readImplementCalls(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return { ok: false, reason: `model-stats.db not found at ${dbPath || '(no path)'}`, calls: [] };
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT task_id AS taskId, model, started_at AS startedAt, turns_used AS turnsUsed FROM model_calls WHERE stage = 'implement'").all();
    return { ok: true, calls: rows.map((r) => ({ ...r })) };
  } catch (e) {
    return { ok: false, reason: `model-stats.db could not be read (${dbPath}): ${e.message}`, calls: [] };
  } finally {
    try { if (db) db.close(); } catch { /* closing a failed open */ }
  }
}

const newGroup = (model) => ({ model, pieces: 0, cleanFirstPass: 0, failedThenPassed: 0, carriedByHand: 0, carriedBySonnet: 0, carriedByOpus: 0, notYetBuilt: 0, runs: 0, medianTurns: null, maxTurns: null, taskIds: [] });

// records: Map id -> record; db: readImplementCalls(...) result; since/until: ms. Returns { models: [group], turnsSource: 'model-stats.db' | 'task records', turnsError: string | null }.
function groupByDraftingModel({ records, db, since, until, failStages, isCarriedByHand, ledgerModel }) {
  const inWindow = (t) => t !== null && t >= since && t <= until;
  const parents = new Set();
  for (const rec of records.values()) if (rec.parentHub) parents.add(String(rec.parentHub));
  const firstCall = new Map();   // task id -> its earliest implement call
  const turnsBy = new Map();     // lane label -> turns_used of the runs that started in the window
  const groups = new Map();
  const group = (label) => { if (!groups.has(label)) groups.set(label, newGroup(label)); return groups.get(label); };
  if (db.ok) {
    for (const c of db.calls) {
      const t = ms(c.startedAt);
      if (t === null) continue;
      const prev = firstCall.get(c.taskId);
      if (!prev || t < prev.t) firstCall.set(c.taskId, { t, model: c.model });
      if (inWindow(t) && Number.isFinite(c.turnsUsed) && c.turnsUsed !== null) {
        const label = draftingLabel(c.model);
        if (!turnsBy.has(label)) turnsBy.set(label, []);
        turnsBy.get(label).push(c.turnsUsed);
      }
    }
  } else {
    // fallback: the last implement run each task kept on itself (implementTurns { turnsUsed, model })
    for (const rec of records.values()) {
      const it = rec.implementTurns;
      if (!it || !Number.isFinite(Number(it.turnsUsed)) || it.turnsUsed === null) continue;
      const history = Array.isArray(rec.history) ? rec.history : [];
      if (!history.some((h) => h && inWindow(ms(h.at)))) continue;
      const label = draftingLabel(it.model);
      if (!turnsBy.has(label)) turnsBy.set(label, []);
      turnsBy.get(label).push(Number(it.turnsUsed));
    }
  }
  for (const rec of records.values()) {
    if (parents.has(rec.id)) continue;
    let label;
    if (db.ok) {
      const first = firstCall.get(rec.id);
      if (!first) continue;
      label = draftingLabel(first.model);
    } else {
      if (!rec.implementTurns) continue;
      label = draftingLabel(rec.implementTurns.model);
    }
    const history = Array.isArray(rec.history) ? rec.history : [];
    if (!history.some((h) => h && inWindow(ms(h.at)))) continue;
    const g = group(label);
    g.pieces += 1;
    g.taskIds.push(rec.id);
    g[pieceOutcome(rec, { failStages, isCarriedByHand, ledgerModel }).bucket] += 1;
  }
  for (const [label, turns] of turnsBy) {
    const g = group(label);
    g.runs = turns.length;
    g.medianTurns = median(turns);
    g.maxTurns = Math.max(...turns);
  }
  const models = [...groups.values()].map((g) => ({ ...g, taskIds: g.taskIds.sort() }))
    .sort((a, b) => b.pieces - a.pieces || b.runs - a.runs || a.model.localeCompare(b.model));
  return { models, turnsSource: db.ok ? 'model-stats.db' : 'task records', turnsError: db.ok ? null : db.reason };
}

module.exports = { draftingLabel, median, readImplementCalls, groupByDraftingModel, UNKNOWN };
