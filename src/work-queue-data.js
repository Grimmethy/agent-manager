'use strict';

// work-queue-data.js -- the data behind GET /api/work-queue (Feature Forge entry work-queue-data-and-page, FF-3): the overseer's work-queue order file,
// turned into display rows by the pinned work-queue row model, one page at a time, each page row joined with its task record, feature entry and friction
// ledger row. The order file is the small index: the counts come from it alone. Records are read for the rows of the asked page only. Nothing is written,
// nothing is kept between calls, and the list is never re-sorted: the order is the order file's (nested items follow their parent, as the row model places them).
//
// CLI (python/dashboard/routes/work_queue.py runs it): JSON arguments {page, pageSize, kinds, severity, countsOnly} on stdin, one JSON line on stdout:
// {ok: true, rows, totalCount, page, pageSize, counts, note} or {ok: false, status: 400|500, error}.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildRows } = require('../python/dashboard/static/js/work-queue/row-model.js');
const { countsOf } = require('../python/dashboard/static/js/work-queue/list-paging.js');
const { resolveFeatureSlug } = require('./feature-rank.js');

const PAGE_SIZE = 50; // "a page of about 50 rows plus counts, never all rows at once"
const KINDS = ['feature', 'fix', 'task'];
const COLOURS = ['red', 'orange', 'yellow', 'muted'];
const STATES = ['adhoc', 'pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'awaiting-confirm', 'coordinating', 'done'];
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

class DataError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function orderFilePath(env) {
  return String(env.AGENT_MANAGER_ORDER_FILE || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'work-queue-order.json');
}

function ledgerPath(env) {
  return String(env.AGENT_MANAGER_FRICTION_LEDGER || '').trim() || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'friction-ledger.jsonl');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return e.code === 'ENOENT' ? null : undefined; }
}

// The order file's rows. Missing or corrupted is a server error: there is no list to show without it.
function readOrder(env) {
  const file = orderFilePath(env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new DataError(500, e.code === 'ENOENT' ? `the work-queue order file is missing (${path.basename(file)}): the overseer has not written it` : `the work-queue order file cannot be read (${e.code || e.message})`);
  }
  let rows;
  try { rows = JSON.parse(text); } catch { throw new DataError(500, `the work-queue order file is corrupted (${path.basename(file)} is not JSON)`); }
  if (!Array.isArray(rows)) throw new DataError(500, `the work-queue order file is corrupted (${path.basename(file)} is not a list of rows)`);
  return rows;
}

function readRegistry(env) {
  const file = String(env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH || '').trim() || path.join(__dirname, '..', 'projects.json');
  const list = readJson(file);
  return Array.isArray(list) ? list.filter((p) => p && typeof p === 'object') : [];
}

function subdirs(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
}

// A lookup of task records by id across every registered project's queue. drafting/ holds one folder per worker.
function taskFinder(registry) {
  const projects = registry.filter((p) => p.pipelineDir).map((p) => {
    const queue = path.join(p.pipelineDir, 'queue');
    const dirs = [];
    for (const state of STATES) {
      dirs.push({ state, dir: path.join(queue, state) });
      if (state === 'drafting') for (const lane of subdirs(path.join(queue, state))) dirs.push({ state, dir: path.join(queue, state, lane) });
    }
    return { project: p, dirs };
  });
  const hubCache = new Map();
  return function find(id) {
    if (!SAFE_ID.test(id)) return null;
    for (const { project, dirs } of projects) {
      for (const { state, dir } of dirs) {
        const file = path.join(dir, `${id}.json`);
        if (!fs.existsSync(file)) continue;
        const record = readJson(file);
        if (!record || typeof record !== 'object') return { state, project: project.label || null, record: null };
        if (!hubCache.has(project.pipelineDir)) hubCache.set(project.pipelineDir, new Map());
        return { state, project: project.label || null, record, featureSlug: resolveFeatureSlug(project.pipelineDir, record, hubCache.get(project.pipelineDir)) };
      }
    }
    return null;
  };
}

function featuresDir(env, registry) {
  const given = String(env.AGENT_MANAGER_FEATURES_DIR || '').trim();
  if (given) return given;
  for (const p of registry) {
    if (p.repoRoot && fs.existsSync(path.join(p.repoRoot, 'features', 'order.json'))) return path.join(p.repoRoot, 'features');
  }
  return null;
}

// What a feature row shows: the entry's own heading ("# Checklist: <name>", else the request's first heading), and done when it has checklist items
// and none is open. null when the entry cannot be read.
function featureEntry(dir, slug) {
  if (!dir || !SAFE_ID.test(slug)) return null;
  let title = null;
  let done = false;
  for (const name of ['checklist.md', 'request.md']) {
    let text;
    try { text = fs.readFileSync(path.join(dir, slug, name), 'utf8'); } catch { continue; }
    if (name === 'checklist.md') done = /^- \[x\]/m.test(text) && !/^- \[ \]/m.test(text);
    const heading = /^#\s+(?:Checklist:\s*)?(.+?)\s*$/m.exec(text);
    if (heading) { title = heading[1]; break; }
  }
  return title === null ? null : { title, done };
}

// The newest ledger row of each asked task id. A missing ledger is not an error; a line that is not JSON is skipped.
function frictionRows(env, ids) {
  const found = new Map();
  let text = '';
  try { text = fs.readFileSync(ledgerPath(env), 'utf8'); } catch { return found; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row && ids.has(row.taskId)) found.set(row.taskId, { blocksWork: row.blocksWork === true, whatSeen: typeof row.whatSeen === 'string' ? row.whatSeen : '' });
  }
  return found;
}

// Display rows of the asked kinds. Built over the whole file first, so numbers and nesting are those of the one shared number line.
function displayRows(orderRows, kinds) {
  const built = buildRows({ rows: orderRows });
  const rows = built.rows.filter((r) => kinds.includes(r.kind));
  const children = new Map();
  for (const r of rows) if (r.parent) children.set(r.parent, (children.get(r.parent) || []).concat(r));
  for (const r of rows) {
    const own = children.get(r.id) || [];
    r.hasChildren = own.length > 0;
    r.collapsed = own.length > 0 && !own.some((c) => c.severity === 'red' || c.severity === 'orange');
  }
  return { rows, malformed: built.note.malformed };
}

function readArgs(args) {
  const whole = (value, name, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (!/^[1-9]\d*$/.test(String(value))) throw new DataError(400, `${name} must be a positive whole number`);
    return Number(value);
  };
  const page = whole(args.page, 'page', 1);
  const pageSize = whole(args.pageSize, 'pageSize', PAGE_SIZE);
  if (pageSize > PAGE_SIZE) throw new DataError(400, `pageSize must be ${PAGE_SIZE} or less: the list is read one page at a time`);
  const kinds = args.kinds ? String(args.kinds).split(',') : KINDS;
  if (!kinds.every((k) => KINDS.includes(k))) throw new DataError(400, `kinds must name only: ${KINDS.join(', ')}`);
  const severity = args.severity && args.severity !== 'all' ? String(args.severity) : null;
  if (severity && !COLOURS.includes(severity)) throw new DataError(400, `severity must be one of: all, ${COLOURS.join(', ')}`);
  return { page, pageSize, kinds, severity, countsOnly: !!args.countsOnly };
}

// Joins one display row with what is known about it. `note` counts what was shown with less than the full data.
function joinRow(row, raw, ctx, note) {
  const out = Object.assign({}, row, { title: row.id, status: null, rank: row.number, featureSlug: null, blocks: [].concat((raw && raw.blocks) || []), project: null, friction: ctx.friction.get(row.id) || null });
  if (row.kind === 'feature') {
    const entry = featureEntry(ctx.features, row.id);
    if (!entry) note.noRecord += 1;
    else {
      out.title = entry.title;
      out.status = entry.done ? 'done' : 'open';
    }
    out.featureSlug = row.id;
  } else {
    const found = ctx.find(row.id);
    if (!found || !found.record) {
      if (found) note.unreadable += 1;
      else note.noRecord += 1;
      out.status = found ? found.state : null;
      out.project = found ? found.project : null;
    } else {
      const record = found.record;
      out.title = typeof record.title === 'string' && record.title ? record.title : row.id;
      out.status = found.state;
      out.project = found.project;
      out.featureSlug = found.featureSlug;
      if (!out.blocks.length) out.blocks = [].concat(record.blocks || []);
      if (!row.severity && record.kind === undefined && record.blocks === undefined) note.withoutFields += 1;
    }
  }
  out.name = out.title;
  return out;
}

// -> {rows, totalCount, page, pageSize, counts, note}; throws DataError (status 400 or 500).
function workQueuePage(args = {}, env = process.env) {
  const asked = readArgs(args);
  const orderRows = readOrder(env);
  const { rows, malformed } = displayRows(orderRows, asked.kinds);
  const counts = countsOf(rows);
  if (asked.countsOnly) return { counts };
  const matching = asked.severity ? rows.filter((r) => r.severity === asked.severity) : rows;
  const pages = Math.max(1, Math.ceil(matching.length / asked.pageSize));
  if (asked.page > pages) throw new DataError(400, `page ${asked.page} is out of bounds: there ${pages === 1 ? 'is 1 page' : `are ${pages} pages`}`);
  const start = (asked.page - 1) * asked.pageSize;
  const slice = matching.slice(start, start + asked.pageSize);

  const byId = new Map();
  for (const raw of orderRows) if (raw && !byId.has(raw.id)) byId.set(raw.id, raw);
  const registry = readRegistry(env);
  const ctx = {
    find: taskFinder(registry),
    features: featuresDir(env, registry),
    friction: frictionRows(env, new Set(slice.map((r) => r.id))),
  };
  const note = { malformed, noRecord: 0, unreadable: 0, withoutFields: 0 };
  return { rows: slice.map((r) => joinRow(r, byId.get(r.id), ctx, note)), totalCount: matching.length, page: asked.page, pageSize: asked.pageSize, counts, note };
}

function cli({ stdin = () => fs.readFileSync(0, 'utf8'), out = (s) => process.stdout.write(s), env = process.env } = {}) {
  let answer;
  try {
    const text = stdin().trim();
    let args = {};
    if (text) {
      try { args = JSON.parse(text); } catch { throw new DataError(400, 'the arguments must be JSON'); }
    }
    answer = Object.assign({ ok: true }, workQueuePage(args || {}, env));
  } catch (e) {
    answer = { ok: false, status: e instanceof DataError ? e.status : 500, error: e instanceof DataError ? e.message : `work-queue data failed: ${e.message}` };
  }
  out(`${JSON.stringify(answer)}\n`);
}

if (require.main === module) cli();

module.exports = { workQueuePage, cli, DataError, PAGE_SIZE };
