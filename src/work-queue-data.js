'use strict';

// work-queue-data.js -- the data behind GET /api/work-queue (Feature Forge entry work-queue-data-and-page, FF-3): the overseer's work-queue order file,
// turned into display rows by the pinned work-queue row model, one page at a time, each page row joined with its task record, feature entry and friction
// ledger row. The list is never re-sorted: the order is the order file's (nested items follow their parent, as the row model places them). FF-6 adds every
// task the order file does not name, after it, newest first (src/work-queue-records.js: the list comes from the queue folders, with a small index file of
// titles that is the one thing this writes); the queue filters and the search are the module's (queue-filter.js). Done tasks the order file does not name
// are in the Done filter only. The owner's pins (src/work-queue-pins.js) are applied to the order before anything else, so a pin shows at once, without
// waiting for the overseer's next pass. A waiting row (on a question, a merge, sub-tasks or a block: the order file's group 'waiting', or a task it does not
// name that sits in such a queue folder) comes after all the others, has no number, and the answer names the first one so the page can head the group.
// filter 'triage' lists every open task grouped by age and cause (src/work-queue-triage.js), narrowed to one group by
// `group`; with `triageTasks` the answer is that group's whole task list, which a bulk action shows the owner before it does anything.
//
// CLI (python/dashboard/routes/work_queue.py runs it): JSON arguments {page, pageSize, kinds, severity, filter, q, project, activeDir, countsOnly, group,
// triageTasks} on stdin,
// one JSON line on stdout: {ok: true, rows, totalCount, page, pageSize, counts, filterCounts, note} or {ok: false, status: 400|500, error}.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildRows } = require('../python/dashboard/static/js/work-queue/row-model.js');
const { countsOf } = require('../python/dashboard/static/js/work-queue/list-paging.js');
const { FILTERS, matchesFilter, countFilters, searchRows } = require('../python/dashboard/static/js/work-queue/queue-filter.js');
const records = require('./work-queue-records.js');
const pins = require('./work-queue-pins.js');
const { triage } = require('./work-queue-triage.js');
const { resolveFeatureSlug } = require('./feature-rank.js');

// The queue folders that mean a task the order file does not name is waiting.
const WAITING_FOLDERS = ['blocked', 'needs-clarification', 'awaiting-confirm', 'coordinating'];
const PAGE_SIZE = 50; // "a page of about 50 rows plus counts, never all rows at once"
const KINDS = ['feature', 'fix', 'task', 'lane', 'hub', 'adhoc'];
const COLOURS = ['red', 'orange', 'yellow', 'muted'];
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

// The kind of the newest ledger row of every task the ledger names (a hand carry's row says nothing about why a task waits).
function ledgerKinds(env) {
  const kinds = new Map();
  let text = '';
  try { text = fs.readFileSync(ledgerPath(env), 'utf8'); } catch { return kinds; }
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row && typeof row.taskId === 'string' && typeof row.kind === 'string' && row.kind !== 'carry') kinds.set(row.taskId, row.kind);
  }
  return kinds;
}

// Display rows of the asked kinds, built over the whole list first, so numbers and nesting are those of the one shared number line.
function displayRows(orderRows, kinds) {
  const built = buildRows({ rows: orderRows });
  return { rows: built.rows.filter((r) => kinds.includes(r.kind)), malformed: built.note.malformed };
}

function setChildren(rows) {
  const children = new Map();
  for (const r of rows) if (r.parent) children.set(r.parent, (children.get(r.parent) || []).concat(r));
  for (const r of rows) {
    const own = children.get(r.id) || [];
    r.hasChildren = own.length > 0;
    r.collapsed = own.length > 0 && !own.some((c) => c.severity === 'red' || c.severity === 'orange');
  }
  return rows;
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
  // A filter neither the module nor the triage view knows (an old or mistyped link) shows every row.
  const filter = FILTERS.includes(args.filter) || args.filter === 'triage' ? args.filter : null;
  return {
    page, pageSize, kinds, severity, filter, q: String(args.q || '').trim(), project: String(args.project || 'all'),
    activeDir: args.activeDir ? String(args.activeDir) : '', countsOnly: !!args.countsOnly,
    group: (filter === 'triage' || args.triageTasks) && args.group ? String(args.group) : '', triageTasks: !!args.triageTasks,
  };
}

// The order file's rows with the owner's pins applied (an open task the order does not name can be pinned too). A pins file that cannot be read never costs
// the list: it is shown without pins and the note says so.
function pinnedOrder(orderRows, found, env) {
  let list;
  try { list = pins.readPins(env); } catch (e) { return { rows: orderRows, note: e.message }; }
  const open = new Set(found.filter((r) => r.state !== 'done').map((r) => r.id));
  return { rows: pins.applyPins(orderRows, list, { exists: (id) => open.has(id) }), note: null };
}

// Marks rows that were unpinned with `movesNextPass` and a label when the order file has not been rewritten since the unpin. The pins file keeps the
// unpin record; the data route only reads it. A missing order file means the row already moved (no record of when the order was last written). A pins
// file that cannot be read never costs the list: the rows keep their places.
function markUnpinMoves(rows, env) {
  let unpinRecords = {};
  try { unpinRecords = pins.readUnpinRecords(env); } catch { unpinRecords = {}; }
  let orderMtime = null;
  try { orderMtime = fs.statSync(orderFilePath(env)).mtimeMs; } catch { orderMtime = null; }
  for (const row of rows) {
    const record = unpinRecords[row.id];
    if (record && orderMtime !== null && orderMtime <= record.orderMtimeAtUnpin) {
      row.movesNextPass = true;
    }
  }
  return rows;
}

// A blocking fix is drawn directly above what it blocks. A pin wins over that: a pinned row, and a row that blocks one, keep the places the pins gave them.
function withoutBlockMoves(rows) {
  const pinned = new Set(rows.filter((r) => r && r.pinned).map((r) => r.id));
  if (!pinned.size) return (input) => input;
  for (const r of rows) if (r && pinned.has(r.parent)) pinned.add(r.id);
  return (input) => {
    if (!input || !input.blocks || !(input.pinned || [].concat(input.blocks).some((id) => pinned.has(id)))) return input;
    return Object.assign({}, input, { blocks: undefined });
  };
}

// The whole list: the order file's rows, each with the task record it names, then every task it does not name, newest first. Rows are
// {input (what the row model reads), record, statuses (what the queue filters read), ranked}.
function wholeList(orderRows, found, scopedToProject) {
  const byId = new Map();
  for (const r of found) {
    if (!byId.has(r.id)) byId.set(r.id, []);
    byId.get(r.id).push(r);
  }
  const used = new Set();
  const list = [];
  for (const raw of orderRows) {
    const isTask = raw && typeof raw === 'object' && raw.kind !== 'feature';
    const record = isTask ? (byId.get(raw.id) || []).find((r) => !used.has(r)) || null : null;
    if (record) used.add(record);
    else if (scopedToProject) continue; // not a task of the asked project
    let input = raw;
    if (record && raw.kind === 'task') input = Object.assign({}, raw, { kind: records.kindOfRecord(record) });
    list.push({ input, raw, record, statuses: record ? records.filterStatuses(record) : [], ranked: true });
  }
  const rest = found.filter((r) => !used.has(r) && SAFE_ID.test(r.id)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const record of rest) {
    const input = { id: record.id, kind: records.kindOfRecord(record), parent: null, severity: 'none' };
    list.push({ input, raw: null, record, statuses: records.filterStatuses(record), ranked: false });
  }
  return list;
}

// An order row says itself whether it waits; a task the order does not name is judged by its folders.
function isWaiting(item) {
  if (item.raw) return item.raw.group === 'waiting';
  return Boolean(item.record && item.record.states.some((s) => WAITING_FOLDERS.includes(s)));
}

// What the row model reads for one item. A waiting row is flat and takes no part in the block placement, and no numbered row is drawn next to one.
function modelInput(input, waits, waitingIds) {
  if (!input || typeof input !== 'object') return input;
  if (waits) return Object.assign({}, input, { parent: null, blocks: undefined, number: undefined });
  if (!input.blocks) return input;
  const blocks = [].concat(input.blocks).filter((id) => !waitingIds.has(id));
  return Object.assign({}, input, { blocks: blocks.length ? blocks : undefined });
}

// Joins one row of the asked page with what is known about it. `note` counts what was shown with less than the full data.
function joinRow(row, item, ctx, note) {
  const out = Object.assign({}, row, { title: row.id, status: null, state: null, rank: row.number, featureSlug: null, blocks: [].concat((item.raw && item.raw.blocks) || []), project: null, adhocShaped: false, friction: ctx.friction.get(row.id) || null });
  if (item.raw && item.raw.pinned) {
    out.pinned = item.raw.pinned;
    out.pinNote = item.raw.pinNote || '';
  }
  out.movesNextPass = Boolean(item.raw && item.raw.movesNextPass);
  if (out.movesNextPass) out.label = 'moves on next pass';
  if (row.kind === 'feature') {
    const entry = featureEntry(ctx.features, row.id);
    if (!entry) note.noRecord += 1;
    else {
      out.title = entry.title;
      out.status = entry.done ? 'done' : 'open';
    }
    out.featureSlug = row.id;
  } else if (!item.record) {
    note.noRecord += 1;
  } else {
    const found = item.record;
    out.status = found.state;
    out.state = found.state;
    out.project = found.project;
    const record = readJson(found.file);
    if (!record || typeof record !== 'object') note.unreadable += 1;
    else {
      out.title = typeof record.title === 'string' && record.title ? record.title : row.id;
      if (!ctx.hubCache.has(found.dir)) ctx.hubCache.set(found.dir, new Map());
      out.featureSlug = resolveFeatureSlug(found.dir, record, ctx.hubCache.get(found.dir));
      if (!out.blocks.length) out.blocks = [].concat(record.blocks || []);
      out.adhocShaped = record.domain === 'adhoc' || record.source === 'manual' || record.source === 'derived_task';
      if (!row.severity && record.kind === undefined && record.blocks === undefined) note.withoutFields += 1;
    }
  }
  out.name = out.title;
  return out;
}

// The identity of a built row across two builds of the list: its project and id when it has a record, else its id.
function rowKey(r, item) {
  return item && item.record ? `${item.record.project}\n${item.record.id}` : `\n${r.id}`;
}

// The display rows of one view of the list (see workQueuePage) with the item each row came from.
function buildView(view, flat, asked, owner, waitingIds) {
  // The row model takes a repeated id as an unreadable row, and two projects can hold one id: the second record goes in under a key of its own, and its
  // id is put back on the row that comes out.
  const items = new Map();
  const taken = new Map();
  const model = withoutBlockMoves(owner.rows);
  const inputs = view.map((i) => {
    const flatInput = flat && i.input && i.input.parent ? Object.assign({}, i.input, { parent: null }) : i.input;
    let input = modelInput(model(flatInput), isWaiting(i), waitingIds);
    const id = input && input.id;
    const n = taken.get(id) || 0;
    if (i.record) {
      taken.set(id, n + 1);
      if (n) input = Object.assign({}, input, { id: `${id}\u0000${n}` });
    }
    const key = input && input.id;
    if (!items.has(key)) items.set(key, i);
    return input;
  });
  const built = displayRows(inputs, asked.kinds);
  const none = { raw: null, record: null };
  const itemFor = new Map(built.rows.map((r) => {
    const item = items.get(r.id) || none;
    if (item.record) r.id = item.record.id;
    return [r, item];
  }));
  for (const [r, item] of itemFor) if (isWaiting(item)) r.number = '';
  return { built, itemFor };
}

// -> {rows, totalCount, page, pageSize, counts, filterCounts, note}; throws DataError (status 400 or 500).
function workQueuePage(args = {}, env = process.env) {
  const asked = readArgs(args);
  const orderRows = readOrder(env);
  const registry = readRegistry(env);
  const projects = records.scoped(registry, asked.project, asked.activeDir);
  const scopedToProject = asked.project !== 'all';
  const found = records.summarize(records.listRecords(projects), env, { prune: !scopedToProject });
  const inTriage = asked.filter === 'triage' || asked.triageTasks;
  const sorted = inTriage ? triage(found.filter((r) => SAFE_ID.test(r.id)), ledgerKinds(env)) : null;
  if (asked.triageTasks) return { tasks: sorted.tasks.filter((t) => !asked.group || t.group === asked.group) };
  const owner = pinnedOrder(orderRows, found, env);
  markUnpinMoves(owner.rows, env);
  const list = wholeList(owner.rows, found, scopedToProject);

  const filterCounts = countFilters(list.map((i) => ({ kind: i.input && i.input.kind, status: i.statuses })));
  // The view: with a filter, its rows; without one, everything but the done tasks the order file does not name.
  let view = list.filter((i) => (asked.filter
    ? matchesFilter({ kind: i.input && i.input.kind, status: i.statuses }, asked.filter)
    : i.ranked || i.record.state !== 'done'));
  filterCounts.all = list.filter((i) => i.ranked || i.record.state !== 'done').length;
  filterCounts.triage = found.filter((r) => r.state !== 'done' && SAFE_ID.test(r.id)).length;
  // Triage: the open tasks only, in group order.
  const triageOf = new Map(); // `project id` -> its triage task
  if (inTriage) {
    sorted.tasks.forEach((t, i) => triageOf.set(`${t.project}\n${t.id}`, Object.assign({ place: i }, t)));
    const taskOf = (i) => (i.record ? triageOf.get(`${i.record.project}\n${i.record.id}`) : undefined);
    view = list.filter((i) => taskOf(i) && (!asked.group || taskOf(i).group === asked.group)).sort((a, b) => taskOf(a).place - taskOf(b).place);
  }

  // The waiting rows go last (triage keeps its own groups).
  if (!inTriage) view = view.filter((i) => !isWaiting(i)).concat(view.filter(isWaiting));
  const waitingIds = new Set(view.filter((i) => isWaiting(i) && i.input).map((i) => i.input.id));

  // A filter or a search gives a flat list: a match must not hide inside a closed parent that does not match.
  const flat = !!(asked.filter || asked.q);
  const { built, itemFor } = buildView(view, flat, asked, owner, waitingIds);
  // A row keeps the number it has in the whole list under every filter and search: the row model numbers from the lowest number it is given, so a
  // filtered list (or a pin that moves a row to the top of one) would count from a different place. The numbers of the whole list are taken from the
  // list itself, built the way the page without a filter builds it.
  if (flat && !inTriage) {
    const whole = list.filter((i) => i.ranked || i.record.state !== 'done');
    const wholeView = whole.filter((i) => !isWaiting(i)).concat(whole.filter(isWaiting));
    const base = buildView(wholeView, false, asked, owner, new Set(wholeView.filter((i) => isWaiting(i) && i.input).map((i) => i.input.id)));
    const numberOf = new Map();
    for (const [r, item] of base.itemFor) if (!isWaiting(item)) numberOf.set(rowKey(r, item), r.number);
    for (const [r, item] of itemFor) {
      const key = rowKey(r, item);
      if (!isWaiting(item) && numberOf.has(key)) r.number = numberOf.get(key);
    }
  }

  let rows = built.rows;
  const features = featuresDir(env, registry);
  if (asked.q) {
    const named = rows.map((r) => {
      const item = itemFor.get(r);
      const entry = r.kind === 'feature' ? featureEntry(features, r.id) : null;
      const title = (entry && entry.title) || (item.record && item.record.summary && item.record.summary.title) || '';
      return { row: r, id: r.id, title, chip: r.chip, reason: r.reason, number: r.number };
    });
    rows = searchRows(named, asked.q).map((n) => n.row);
  }
  setChildren(rows);
  const counts = countsOf(rows);
  if (asked.countsOnly) return { counts, filterCounts };
  const matching = asked.severity ? rows.filter((r) => r.severity === asked.severity) : rows;
  const pages = Math.max(1, Math.ceil(matching.length / asked.pageSize));
  if (asked.page > pages) throw new DataError(400, `page ${asked.page} is out of bounds: there ${pages === 1 ? 'is 1 page' : `are ${pages} pages`}`);
  const start = (asked.page - 1) * asked.pageSize;
  const slice = matching.slice(start, start + asked.pageSize);

  const hubCache = new Map(); // per pipeline folder, for resolveFeatureSlug
  const ctx = {
    features,
    friction: frictionRows(env, new Set(slice.map((r) => r.id))),
    hubCache,
  };
  const note = { malformed: built.malformed, noRecord: 0, unreadable: 0, withoutFields: 0 };
  if (owner.note) note.pins = owner.note;
  const shown = slice.map((r) => {
    const row = joinRow(r, itemFor.get(r), ctx, note);
    const task = inTriage ? triageOf.get(`${row.project}\n${row.id}`) : null;
    if (task) row.triage = { month: task.month, cause: task.cause };
    return row;
  });
  const answer = { rows: shown, totalCount: matching.length, page: asked.page, pageSize: asked.pageSize, counts, filterCounts, note };
  if (inTriage) answer.triage = { groups: sorted.groups, total: sorted.tasks.length };
  else {
    const waits = matching.filter((r) => isWaiting(itemFor.get(r)));
    if (waits.length) answer.waiting = { first: waits[0].id, count: waits.length };
  }
  return answer;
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

module.exports = { workQueuePage, cli, DataError, PAGE_SIZE, featuresDir };
