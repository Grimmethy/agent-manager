'use strict';

// work-queue-pins.js -- the owner's pins: "this row is number n" (Feature Forge entry one-work-queue, FF-6, decision Q13: the owner's word wins over the
// overseer). The one place the pin file is read and written, and the one place its meaning is worked out: the dashboard's Work queue data
// (src/work-queue-data.js) and the overseer (agent-manager-pipeline-ops) both call this.
//
// The file is a JSON list of {id, number, note, at}. id is a task id or a feature slug; number is a place on the shared number line. A pinned row takes that
// number as a top-level row (a nested task is lifted out of its feature; a feature brings its tasks); the other rows keep their order and are numbered around
// it. Two pins on one number: the newer one takes it, the older one the next. A number past the end of the list puts the row last.
// A waiting row (group 'waiting', written by the overseer) has no number and stays after all the numbered ones; a pin gives it a number like any other row.
//
// CLI (python/dashboard/routes/work_queue.py runs it): {action: 'set'|'remove'|'list', id, number, note} on stdin, one JSON line on stdout:
// {ok: true, pins} or {ok: false, status: 400|500, error}.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeAtomicSync } = require('./atomic-write.js');

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

class PinError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function pinsPath(env) {
  return String(env.AGENT_MANAGER_WORK_QUEUE_PINS || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'work-queue-pins.json');
}

const validNumber = (n) => Number.isInteger(n) && n >= 1;

// The order file the unpin records compare against (the overseer writes it; read here only).
function orderFilePath(env) {
  return String(env.AGENT_MANAGER_ORDER_FILE || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'work-queue-order.json');
}

const orderMtime = (env) => {
  try { return fs.statSync(orderFilePath(env)).mtimeMs; } catch { return null; }
};

function writeEntries(env, entries) {
  writeAtomicSync(pinsPath(env), `${JSON.stringify(entries, null, 2)}\n`);
}

// No file = no pins. A file that cannot be read as a list is an error: a write on top of it would lose the owner's pins.
function readEntries(env) {
  const file = pinsPath(env);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new PinError(500, `the pins file cannot be read (${e.code || e.message})`);
  }
  let list;
  try { list = JSON.parse(text); } catch { list = null; }
  if (!Array.isArray(list)) throw new PinError(500, `the pins file is corrupted (${path.basename(file)} is not a list)`);
  return list.filter((p) => p && typeof p.id === 'string' && SAFE_ID.test(p.id) && (p.unpinned === true || validNumber(p.number)));
}

// The owner's live pins (unpin records left by removePin are not pins).
function readPins(env) {
  return readEntries(env).filter((p) => !p.unpinned);
}

// The unpin records, by id: {id, unpinned: true, wasNumber, orderMtimeAtUnpin}. A pin set again for the id drops its record.
function readUnpinRecords(env) {
  const out = {};
  for (const p of readEntries(env)) if (p.unpinned === true) out[p.id] = p;
  return out;
}

function setPin(env, { id, number, note } = {}, now = new Date()) {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) throw new PinError(400, 'id must be a task id or a feature name');
  const n = typeof number === 'string' && /^\s*\d+\s*$/.test(number) ? Number(number) : number;
  if (!validNumber(n)) throw new PinError(400, 'number must be a positive whole number');
  const entries = readEntries(env).filter((p) => p.id !== id);
  entries.push({ id, number: n, note: typeof note === 'string' ? note.trim() : '', at: now.toISOString() });
  writeEntries(env, entries);
  return entries.filter((p) => !p.unpinned);
}

function removePin(env, { id } = {}) {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) throw new PinError(400, 'id must be a task id or a feature name');
  const entries = readEntries(env);
  const pin = entries.find((p) => !p.unpinned && p.id === id);
  if (!pin) return entries.filter((p) => !p.unpinned);
  const next = entries.filter((p) => p.id !== id);
  next.push({ id, unpinned: true, wasNumber: pin.number, orderMtimeAtUnpin: orderMtime(env) });
  writeEntries(env, next);
  return next.filter((p) => !p.unpinned);
}

const childSuffix = (row) => {
  const text = String(row.number === undefined ? '' : row.number);
  const dot = text.lastIndexOf('.');
  return dot < 0 ? null : text.slice(dot + 1);
};

// rows: order rows {id, parent, number?, ...} in list order, each top-level row followed by its children. exists(id) says whether a pinned id that the rows do
// not name is a task that is still open: it then joins the list at its number. -> the rows in pinned order, the pinned ones carrying `pinned` (the number) and
// `pinNote`. Rows that had numbers are numbered again. Without a pin that applies, the rows come back as they are. Running it on its own output changes nothing.
function applyPins(rows, pins, { exists = () => false } = {}) {
  const byId = new Map((pins || []).filter((p) => !p.unpinned).map((p) => [p.id, p]));
  if (!byId.size) return rows;
  const named = new Set(rows.map((r) => r && r.id));
  const added = [...byId.values()].filter((p) => !named.has(p.id) && exists(p.id))
    .map((p) => ({ id: p.id, kind: 'task', parent: null, severity: 'none', reason: 'pinned by the owner' }));
  if (!added.length && !rows.some((r) => r && byId.has(r.id))) return rows;

  const all = rows.concat(added);
  const tops = new Set(all.filter((r) => r && !r.parent).map((r) => r.id));
  const groups = new Map(); // parent id -> its rows that stay nested
  const taken = new Set(); // pinned ids already placed in a pinned group (a repeated id is pinned once)
  const free = [];
  const waiting = [];
  const pinned = [];
  for (const row of all) {
    const pin = row && !taken.has(row.id) ? byId.get(row.id) : undefined;
    if (pin) {
      taken.add(row.id);
      const lifted = Object.assign({}, row, { parent: null, pinned: pin.number, pinNote: pin.note || '' });
      delete lifted.group;
      pinned.push({ pin, row: lifted });
    } else if (row && row.group === 'waiting') {
      waiting.push(row);
    } else if (row && row.parent && tops.has(row.parent)) {
      if (!groups.has(row.parent)) groups.set(row.parent, []);
      groups.get(row.parent).push(row);
    } else {
      free.push(row);
    }
  }
  pinned.sort((a, b) => a.pin.number - b.pin.number || String(b.pin.at || '').localeCompare(String(a.pin.at || '')));

  const line = [];
  let f = 0;
  let p = 0;
  while (f < free.length || p < pinned.length) {
    if (p < pinned.length && (pinned[p].pin.number <= line.length + 1 || f >= free.length)) line.push(pinned[p++].row);
    else line.push(free[f++]);
  }

  const numbered = all.some((r) => r && r.number !== undefined);
  const out = [];
  line.forEach((row, i) => {
    out.push(numbered && row ? Object.assign({}, row, { number: i + 1 }) : row);
    for (const child of (row && groups.get(row.id)) || []) {
      const suffix = childSuffix(child);
      out.push(numbered && suffix !== null ? Object.assign({}, child, { number: `${i + 1}.${suffix}` }) : child);
    }
  });
  for (const row of waiting) {
    const copy = Object.assign({}, row);
    delete copy.number;
    out.push(copy);
  }
  return out;
}

// The dispatch order with the pins honoured. ordered: [{task: {taskId}, reason, ...}]; rows: applyPins' output. Only the pinned tasks and the tasks under a
// pinned feature move: each goes right after the last unmoved task that stands above it in the rows. Every other task keeps its place among the rest.
function orderDispatch(ordered, rows) {
  const pinnedTop = new Map(rows.filter((r) => r && r.pinned).map((r) => [r.id, r.pinned]));
  const moved = new Map(); // task id -> the pin number it moves by
  for (const r of rows) {
    if (!r) continue;
    const n = pinnedTop.get(r.id) || pinnedTop.get(r.parent);
    if (n) moved.set(r.id, n);
  }
  const idOf = (item) => item && item.task && item.task.taskId;
  const items = new Map();
  for (const item of ordered) if (moved.has(idOf(item))) items.set(idOf(item), item);
  if (!items.size) return ordered;

  const out = ordered.filter((item) => !items.has(idOf(item)));
  const unmoved = new Set(out.map(idOf));
  let after = null; // the last unmoved task seen above, in the rows
  let tail = 0; // how many moved tasks already sit right after it
  for (const r of rows) {
    if (!r) continue;
    if (unmoved.has(r.id)) {
      after = r.id;
      tail = 0;
    } else if (items.has(r.id)) {
      const item = items.get(r.id);
      items.delete(r.id);
      const at = after === null ? 0 : out.findIndex((x) => idOf(x) === after) + 1;
      out.splice(at + tail, 0, Object.assign({}, item, { reason: `pinned #${moved.get(r.id)} by the owner; ${item.reason || ''}` }));
      tail += 1;
    }
  }
  return out;
}

function cli({ stdin = () => fs.readFileSync(0, 'utf8'), out = (s) => process.stdout.write(s), env = process.env } = {}) {
  let answer;
  try {
    let args;
    try { args = JSON.parse(stdin().trim() || '{}') || {}; } catch { throw new PinError(400, 'the arguments must be JSON'); }
    const actions = { set: setPin, remove: removePin, list: readPins };
    if (!actions[args.action]) throw new PinError(400, 'action must be set, remove or list');
    answer = { ok: true, pins: actions[args.action](env, args) };
  } catch (e) {
    answer = { ok: false, status: e instanceof PinError ? e.status : 500, error: e instanceof PinError ? e.message : `the pins could not be saved: ${e.message}` };
  }
  out(`${JSON.stringify(answer)}\n`);
}

if (require.main === module) cli();

module.exports = { pinsPath, readPins, readUnpinRecords, setPin, removePin, applyPins, orderDispatch, cli, PinError };
