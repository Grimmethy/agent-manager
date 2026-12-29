'use strict';

// CEO Concerns (Feature Forge 'CEO Concerns', owner 2026-12-14). A concern is a queue record (source 'ceo_concern') that needs to be broken into
// pieces or handed to a role. It shares the one priority order: filing adds a dispatch entry like any task. This file is the only writer of a
// concern's state; the CEO worker (concern-handler.js) and a person (the Concerns page, through this CLI) use the same decide().
//
// Where a record lives follows its state:
//   waiting on the CEO        queue/pending/   (a lane can claim it)
//   waiting on another role,
//   flagged, or needs-owner   queue/concerns/  (no lane claims it)
//   broken into pieces, dropped  queue/done/
//
// Refiling: the first time it goes back in the queue. Refiled again with nothing added in between (no hand-off, no note) it is 'flagged' and waits
// for the owner, so a worker can never spin on it.
//
// CLI (JSON on stdout): node concern.js roles | list | file '<json>' | act '<json>' | settle <record file>
// The pipeline dir is AGENT_MANAGER_PIPELINE_DIR, else this checkout (agent-manager's own queue).

const fs = require('fs');
const path = require('path');
const { appendHistoryEvent } = require('./task-history.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const SOURCE = 'ceo_concern';
const PREFIX = 'concern-';
const ACTIONS = ['hand', 'break', 'refile', 'drop', 'ask', 'note', 'daily'];
const CLOSED = new Set(['broken', 'dropped']);
const PERSON_MOVABLE = ['pending', 'concerns', 'blocked'];
const ALL_DIRS = ['pending', 'concerns', 'blocked', 'done'];

// The profession registry: src/concern-roles.json is the one list the dashboard, the chat plugin and the Concerns page read.
// Each entry has an id, a label and a colour; an entry marked chatsOnly (Conversational) exists for chats and takes no concerns.
// NEUTRAL_GREY is the reserved 'disconnected' grey of the chat plugin's static/professions.json (#808080), shown for a missing colour.
const NEUTRAL_GREY = '#808080';
const lastGood = new Map(); // file path -> the last list that was read and parsed

function rolesFile(env) {
  return String(env.CEO_ROLES_PATH || '').trim() || path.join(__dirname, 'concern-roles.json');
}

function normalise(list) {
  if (!Array.isArray(list)) throw new Error('the profession list is not an array');
  return list
    .filter((e) => e && typeof e.id === 'string' && e.id.trim())
    .map((e) => ({
      id: e.id.trim(),
      label: text(e.label) || e.id.trim(),
      colour: /^#[0-9a-fA-F]{6}$/.test(text(e.colour)) ? text(e.colour) : NEUTRAL_GREY,
      chatsOnly: e.chatsOnly === true,
    }));
}

// { list, stale, warning }: every profession with a colour and a label. A missing colour reads as the neutral grey and a missing label as the id.
// When the file cannot be read or parsed the last good list for that file comes back with stale: true and a warning; with no good list yet it throws.
function readProfessions(env = process.env) {
  const file = rolesFile(env);
  try {
    const list = normalise(JSON.parse(fs.readFileSync(file, 'utf8')));
    lastGood.set(file, list);
    return { list, stale: false, warning: null };
  } catch (e) {
    if (lastGood.has(file)) return { list: lastGood.get(file), stale: true, warning: `profession list unreadable, showing the last good list: ${e.message}` };
    throw e;
  }
}

// Every profession, chats-only ones included.
function professions(env = process.env) {
  return readProfessions(env).list;
}

// The professions that can hold a concern: the list without the chats-only entries.
function roles(env = process.env) {
  return professions(env).filter((r) => !r.chatsOnly);
}

function defaultPipelineDir(env = process.env) {
  return env.AGENT_MANAGER_PIPELINE_DIR || path.join(__dirname, '..');
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function need(value, what) {
  if (!text(value)) throw new Error(`concern: ${what} is required`);
  return text(value);
}

function isConcern(record) {
  return Boolean(record) && record.source === SOURCE && Boolean(record.concern);
}

function dirFor(concern) {
  if (CLOSED.has(concern.state)) return 'done';
  // The CEO's own queue, and the Dev Manager's: a stalled task handed to the dev manager is work its worker takes next.
  return concern.state === 'waiting' && (concern.role === 'ceo' || concern.role === 'dev-manager') ? 'pending' : 'concerns';
}

function newRecord({ id, title, body, premium, parent, now }) {
  const record = {
    id,
    domain: SOURCE,
    source: SOURCE,
    title: need(title, 'title'),
    promptContext: { rawText: need(body, 'body') },
    humanQueued: true,
    createdAt: now,
    status: 'waiting',
    concern: { role: 'ceo', state: 'waiting', filedAt: now, refiles: [], log: [] },
  };
  if (premium === true) record.premiumPriority = true;
  if (parent) record.concern.parent = parent;
  appendHistoryEvent(record, 'filed', parent ? `piece of ${parent}` : 'CEO concern filed');
  return record;
}

// Has anything been added since the last refile? A hand-off or a note counts; another refile does not.
function changedSinceLastRefile(concern) {
  for (let i = concern.log.length - 1; i >= 0; i -= 1) {
    const action = concern.log[i].action;
    if (action === 'refile') return false;
    if (action === 'hand' || action === 'note') return true;
  }
  return true;
}

// Applies one decision to the record in memory. Throws (and changes nothing) on a decision that is not valid.
// decision: { action, role?, reason?, needs?, note?, pieces?: [{ title, body }] }
function decide(record, decision, { by, now = new Date().toISOString(), env = process.env } = {}) {
  if (!isConcern(record)) throw new Error('concern: not a concern record');
  const concern = record.concern;
  if (CLOSED.has(concern.state)) throw new Error(`concern: already ${concern.state}`);
  const action = text(decision && decision.action);
  if (!ACTIONS.includes(action)) throw new Error(`concern: unknown action "${action}" (one of ${ACTIONS.join(', ')})`);
  const entry = { at: now, by: need(by, 'by'), action };
  let state = 'waiting';
  let role = concern.role;
  if (action === 'hand') {
    role = need(decision.role, 'role');
    if (professions(env).some((r) => r.id === role && r.chatsOnly)) throw new Error(`concern: ${role} is for chats only and takes no concerns`);
    if (!roles(env).some((r) => r.id === role)) throw new Error(`concern: unknown role "${role}"`);
    if (role === concern.role) throw new Error(`concern: already with ${role}`);
    entry.role = role;
    entry.reason = need(decision.reason, 'reason');
  } else if (action === 'refile') {
    entry.reason = need(decision.reason, 'reason');
    entry.needs = need(decision.needs, 'what would need to change (needs)');
    if (concern.refiles.length > 0 && !changedSinceLastRefile(concern)) state = 'flagged';
    concern.refiles.push({ at: now, by: entry.by, reason: entry.reason, needs: entry.needs });
  } else if (action === 'daily') {
    // A flag: the role and the state stay as they are, so the record does not move. Only a literal true or false is accepted.
    if (typeof decision.on !== 'boolean') throw new Error('concern: daily must be true or false');
    entry.on = decision.on;
    state = concern.state;
    concern.checkDaily = decision.on;
  } else if (action === 'note') {
    entry.note = need(decision.note, 'note');
  } else if (action === 'ask') {
    entry.reason = need(decision.reason, 'the question (reason)');
    state = 'needs-owner';
  } else if (action === 'drop') {
    entry.reason = need(decision.reason, 'reason');
    state = 'dropped';
  } else if (action === 'break') {
    const pieces = Array.isArray(decision.pieces) ? decision.pieces : [];
    if (pieces.length === 0) throw new Error('concern: break needs at least one piece');
    concern.pendingPieces = pieces.map((p) => ({ title: need(p && p.title, 'piece title'), body: need(p && p.body, 'piece body') }));
    entry.reason = text(decision.reason);
    state = 'broken';
  }
  concern.role = role;
  concern.state = state;
  concern.log.push(entry);
  record.status = state;
  appendHistoryEvent(record, `concern-${action}`, `${entry.by}: ${entry.reason || entry.note || entry.role || ''}`.slice(0, 200));
  return record;
}

function recordPath(pipelineDir, dir, id) {
  return path.join(pipelineDir, 'queue', dir, `${id}.json`);
}

function readRecord(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function checkId(id) {
  if (typeof id !== 'string' || !/^concern-[a-z0-9-]+$/.test(id)) throw new Error('concern: bad id');
  return id;
}

// question.js uses this too, with its own event name.
function dispatch(opts, event = 'concern') {
  return {
    add: opts.enqueue || ((record, pipelineDir) => require('./dispatch-enqueue.js').enqueueTask(record.id, pipelineDir, { event })),
    remove: opts.dequeue || ((id) => require('../scripts/dispatch-cleanup.js').removeTaskFromQueue(id)),
  };
}

// A dispatch problem never undoes a decision that is already on disk; the overseer lists pending work on its next pass.
function quietly(what, fn) {
  try {
    fn();
  } catch (e) {
    console.error(`concern: ${what} failed: ${e && e.message ? e.message : e}`);
  }
}

// Puts a record where its state says, writing any pieces a 'break' left on it first. Safe to run twice: piece ids come from the parent's id.
function place(pipelineDir, record, fromFile, opts = {}) {
  const queue = dispatch(opts);
  const concern = record.concern;
  const pieces = concern.pendingPieces || [];
  pieces.forEach((piece, i) => {
    const id = `${record.id}-p${i + 1}`;
    if (ALL_DIRS.some((d) => fs.existsSync(recordPath(pipelineDir, d, id)))) return;
    const child = newRecord({ id, title: piece.title, body: piece.body, premium: record.premiumPriority, parent: record.id, now: new Date().toISOString() });
    writeJsonAtomicSync(recordPath(pipelineDir, 'pending', id), child);
    quietly('adding a piece to the queue', () => queue.add(child, pipelineDir));
  });
  if (pieces.length > 0) {
    concern.pieces = pieces.map((_, i) => `${record.id}-p${i + 1}`);
    delete concern.pendingPieces;
  }
  const dir = dirFor(concern);
  const target = recordPath(pipelineDir, dir, record.id);
  writeJsonAtomicSync(target, record);
  if (fromFile && path.resolve(fromFile) !== path.resolve(target)) fs.rmSync(fromFile, { force: true });
  // Remove and add again, so a refiled concern goes to the back of the queue.
  quietly('removing the queue entry', () => queue.remove(record.id));
  if (dir === 'pending') quietly('adding the queue entry', () => queue.add(record, pipelineDir));
  return target;
}

function file(pipelineDir, { title, body, premium, by } = {}, opts = {}) {
  const now = new Date().toISOString();
  const slug = need(title, 'title').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';
  const record = newRecord({ id: `${PREFIX}${slug}-${Date.now()}`, title, body, premium, now });
  if (text(by)) record.raisedFrom = text(by);
  writeJsonAtomicSync(recordPath(pipelineDir, 'pending', record.id), record);
  quietly('adding the queue entry', () => dispatch(opts).add(record, pipelineDir));
  return record;
}

function findForAction(pipelineDir, id) {
  for (const dir of PERSON_MOVABLE) {
    const candidate = recordPath(pipelineDir, dir, id);
    const record = readRecord(candidate);
    if (record) return { record, file: candidate };
  }
  return null;
}

// A person's action from the page or the CLI. Refused while a worker holds the concern.
function act(pipelineDir, id, decision, by, opts = {}) {
  const found = findForAction(pipelineDir, checkId(id));
  if (!found) throw new Error('concern: not open to change right now (a worker may have it, or it is closed)');
  decide(found.record, decision, { by, env: opts.env });
  if (text(decision.action) === 'daily') {
    // A flag, not a move: rewrite the record where it sits, keeping its place in the queue and any blocked reason.
    writeJsonAtomicSync(found.file, found.record);
    return found.record;
  }
  delete found.record.blockedReason;
  delete found.record.blockedStage;
  place(pipelineDir, found.record, found.file, opts);
  return found.record;
}

// Run by local-worker.sh after the CEO worker's tick moved the record to done/: put it where its new state says.
function settle(recordFile, opts = {}) {
  const record = readRecord(recordFile);
  if (!isConcern(record)) return null;
  const pipelineDir = path.resolve(path.dirname(recordFile), '..', '..');
  delete record.terminalDisposition;
  return place(pipelineDir, record, recordFile, opts);
}

// The time of the newest note in a concern's log, or null when there is none.
function lastNoteAt(log) {
  for (let i = log.length - 1; i >= 0; i -= 1) if (log[i].action === 'note') return log[i].at;
  return null;
}

function view(record, where) {
  const c = record.concern;
  return {
    id: record.id,
    title: record.title,
    body: (record.promptContext && record.promptContext.rawText) || '',
    role: c.role,
    state: c.state,
    where,
    stuck: where === 'blocked' ? String(record.blockedReason || 'the worker could not decide') : '',
    filedAt: c.filedAt,
    refileCount: c.refiles.length,
    needs: c.refiles.length ? c.refiles[c.refiles.length - 1].needs : '',
    log: c.log,
    parent: c.parent || '',
    pieces: c.pieces || [],
    premium: record.premiumPriority === true,
    checkDaily: c.checkDaily === true,
    lastNoteAt: lastNoteAt(c.log),
  };
}

function concernFiles(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return [];
  }
  return names.filter((n) => n.startsWith(PREFIX) && n.endsWith('.json')).map((n) => path.join(dir, n));
}

function list(pipelineDir) {
  const out = new Map();
  const add = (file, where) => {
    const record = readRecord(file);
    if (isConcern(record) && !out.has(record.id)) out.set(record.id, view(record, where));
  };
  const drafting = path.join(pipelineDir, 'queue', 'drafting');
  let lanes = [];
  try {
    lanes = fs.readdirSync(drafting);
  } catch (_) { /* no drafting/ yet */ }
  for (const lane of lanes) concernFiles(path.join(drafting, lane)).forEach((f) => add(f, 'working'));
  for (const dir of ALL_DIRS) concernFiles(path.join(pipelineDir, 'queue', dir)).forEach((f) => add(f, dir));
  return [...out.values()].sort((a, b) => String(a.filedAt).localeCompare(String(b.filedAt)));
}

module.exports = { SOURCE, ACTIONS, NEUTRAL_GREY, roles, professions, readProfessions, newRecord, decide, place, file, act, settle, list, isConcern, dirFor, dispatch };

if (require.main === module) {
  const [command, argument] = process.argv.slice(2);
  try {
    const pipelineDir = defaultPipelineDir();
    let result;
    if (command === 'roles') result = roles();
    else if (command === 'list') result = list(pipelineDir);
    else if (command === 'file') result = file(pipelineDir, JSON.parse(argument));
    else if (command === 'act') {
      const a = JSON.parse(argument);
      result = act(pipelineDir, a.id, a.decision, a.by);
    } else if (command === 'settle') result = { placed: settle(argument) };
    else throw new Error('usage: concern.js roles | list | file <json> | act <json> | settle <record file>');
    process.stdout.write(JSON.stringify(result));
  } catch (e) {
    console.error(e && e.message ? e.message : String(e));
    process.exit(1);
  }
}
