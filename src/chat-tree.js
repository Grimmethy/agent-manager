'use strict';
const { findParentCycle } = require('./task-graph-cycle-guard');

const STATES = ['working', 'waiting', 'stuck', 'needs-you', 'finished'];
const STATE_ALIAS = { done: 'finished', complete: 'finished', blocked: 'stuck', question: 'needs-you', ask: 'needs-you' };

function normalizeState(state) {
  if (STATES.includes(state)) return state;
  if (typeof state === 'string' && Object.prototype.hasOwnProperty.call(STATE_ALIAS, state)) return STATE_ALIAS[state];
  return 'working';
}

function isObject(v) {
  return v !== null && typeof v === 'object';
}

function textOr(v, fallback) {
  return typeof v === 'string' ? v : fallback;
}

function timeOrNull(v) {
  return typeof v === 'string' || typeof v === 'number' ? v : null;
}

function readSource(source) {
  const value = typeof source === 'function' ? source() : source;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError('source did not return an array');
  return value.filter(isObject);
}

function makeRow(fields) {
  return {
    id: fields.id,
    parent: fields.parent,
    kind: fields.kind,
    role: fields.role,
    title: fields.title,
    state: fields.state,
    lastActivity: fields.lastActivity,
    count: 0,
    viewOnly: fields.viewOnly,
  };
}

// buildChatTree(sources, options) -> { rows, missing }
// sources: { chats, questions, terminals }, each an array or a function returning one.
// options: { ceoId = 'ceo', knownRoles = null }. A chat whose role is not in knownRoles goes under the CEO.
// A source that throws is named in missing and treated as empty; the other rows still return.
// Only id, parent, kind, role, title, state, lastActivity, count and viewOnly are copied; no message text.
function buildChatTree(sources = {}, options = {}) {
  const ceoId = options.ceoId || 'ceo';
  const knownRoles = Array.isArray(options.knownRoles) ? new Set(options.knownRoles) : null;
  const missing = [];
  const read = (name) => {
    try {
      return readSource(sources[name]);
    } catch (err) {
      missing.push(name);
      return [];
    }
  };
  const chatsIn = read('chats');
  const questionsIn = read('questions');
  const terminalsIn = read('terminals');

  const chatById = new Map();
  for (const chat of chatsIn) {
    if (chat.id != null && !chatById.has(chat.id)) chatById.set(chat.id, chat);
  }
  const parentOfChat = (id) => {
    const chat = chatById.get(id);
    return chat && chat.parent != null ? chat.parent : null;
  };

  const chatParent = (id) => {
    const chat = chatById.get(id);
    const parent = chat.parent;
    if (parent == null || !chatById.has(parent)) return ceoId;
    if (knownRoles && !knownRoles.has(chat.role)) return ceoId;
    const guard = findParentCycle(id, parentOfChat);
    return guard.status === 'ok' ? parent : ceoId;
  };

  const rows = [
    makeRow({ id: ceoId, parent: null, kind: 'ceo', role: 'ceo', title: 'CEO', state: 'working', lastActivity: null, viewOnly: false }),
  ];

  for (const [id, chat] of chatById) {
    rows.push(makeRow({
      id,
      parent: chatParent(id),
      kind: 'chat',
      role: textOr(chat.role, null),
      title: textOr(chat.title, ''),
      state: normalizeState(chat.state),
      lastActivity: timeOrNull(chat.lastActivity),
      viewOnly: false,
    }));
  }

  for (const q of questionsIn) {
    rows.push(makeRow({
      id: q.id,
      parent: chatById.has(q.holder) ? q.holder : ceoId,
      kind: 'question',
      role: textOr(q.holder, null),
      title: textOr(q.title, ''),
      state: 'needs-you',
      lastActivity: timeOrNull(q.lastActivity),
      viewOnly: false,
    }));
  }

  for (const t of terminalsIn) {
    rows.push(makeRow({
      id: t.id,
      parent: t.parent != null && chatById.has(t.parent) ? t.parent : ceoId,
      kind: 'terminal',
      role: textOr(t.role, null),
      title: textOr(t.title, ''),
      state: normalizeState(t.state),
      lastActivity: timeOrNull(t.lastActivity),
      viewOnly: true,
    }));
  }

  const counts = new Map();
  for (const row of rows) {
    if (row.parent != null) counts.set(row.parent, (counts.get(row.parent) || 0) + 1);
  }
  for (const row of rows) row.count = counts.get(row.id) || 0;

  return { rows, missing };
}

module.exports = { buildChatTree, normalizeState };
