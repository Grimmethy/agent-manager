'use strict';

// Private topic tagging (FF-3). Pure functions, no I/O, no timers. Both note writers
// (transcript-index-sweep.js, context-log-sweep.js) call tagsFor() inside their existing
// write paths and render the result as one machine-readable `Tags:` line. Public consumers
// (Outreach FF-3) must call isPrivateNote(noteText) and exclude every note where it is true.
//
// The topic list lives in config (config.js `privateTopics`, overridable through the
// AGENT_MANAGER_PRIVATE_TOPICS env var). People are detected generically by structure only;
// the detector returns a boolean, so no personal name ever reaches a tag or the config.

const PRIVATE_PREFIX = 'private/';
const PEOPLE_TAG = 'private/people';
const UNCLASSIFIED_TAG = 'private/unclassified';

const DEFAULT_PRIVATE_TOPICS = Object.freeze([
  'property-forager', 'taxharvest', 'books', 'sales', 'clients',
].map((name) => Object.freeze({ name })));

let warned = false;
function warnOnce(msg) {
  if (warned) return;
  warned = true;
  console.error(`[private-topics] ${msg}`);
}

function normalizeTopic(t) {
  const obj = typeof t === 'string' ? { name: t } : t;
  if (!obj || typeof obj !== 'object' || typeof obj.name !== 'string') return null;
  const name = obj.name.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return null;
  const list = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()) : []);
  return { name, repos: list(obj.repos), paths: list(obj.paths), terms: list(obj.terms) };
}

// raw: undefined/'' -> defaults; array -> used directly; string -> JSON array or comma list.
// Anything malformed falls back to the defaults (logged once) so tagging keeps working.
function loadPrivateTopics(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_PRIVATE_TOPICS.map((t) => normalizeTopic(t));
  let list = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s.startsWith('[')) {
      try { list = JSON.parse(s); } catch { list = null; }
    } else {
      list = s.split(',').map((x) => x.trim()).filter(Boolean);
    }
  }
  const out = Array.isArray(list) ? list.map(normalizeTopic) : [];
  if (!Array.isArray(list) || out.length === 0 || out.some((t) => !t)) {
    warnOnce('malformed private topic config; using the default topic list');
    return DEFAULT_PRIVATE_TOPICS.map((t) => normalizeTopic(t));
  }
  return out;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Case-insensitive, alphanumeric word boundaries; separators in a term match -, _ or space.
function termRegex(term) {
  const body = escapeRe(term.trim()).replace(/[-_ ]+/g, '[-_ ]?');
  return new RegExp(`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])`, 'i');
}

function matchTopics(input, topics) {
  const { repo = '', paths = [], text = '' } = input || {};
  const list = (Array.isArray(topics) ? topics : DEFAULT_PRIVATE_TOPICS).map(normalizeTopic).filter(Boolean);
  const pathList = (Array.isArray(paths) ? paths : []).map(String);
  const corpus = [String(repo || ''), ...pathList, String(text || '')].join('\n');
  const lowerRepo = String(repo || '').toLowerCase();
  const lowerPaths = pathList.map((p) => p.toLowerCase());
  const hits = new Set();
  for (const topic of list) {
    const terms = [topic.name, ...topic.terms];
    if (terms.some((term) => termRegex(term).test(corpus))
      || topic.repos.some((r) => r.toLowerCase() === lowerRepo)
      || topic.paths.some((p) => lowerPaths.some((lp) => lp.includes(p.toLowerCase())))) {
      hits.add(topic.name);
    }
  }
  return [...hits].sort();
}

// Structural words that are code, tool, repo or product identifiers, never a person.
const NOT_A_NAME = new Set([
  'claude', 'code', 'agent', 'manager', 'second', 'brain', 'feature', 'forge', 'node', 'javascript',
  'typescript', 'github', 'git', 'python', 'anthropic', 'opus', 'sonnet', 'haiku', 'chat', 'plugin',
  'pipeline', 'task', 'queue', 'read', 'write', 'edit', 'bash', 'grep', 'glob', 'transcript',
  'session', 'dashboard', 'config', 'notes', 'note', 'outreach', 'secondbrain', 'monday', 'tuesday',
  'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'the', 'this', 'that',
]);
const NOT_A_MENTION = new Set([
  'param', 'params', 'returns', 'return', 'type', 'types', 'example', 'see', 'todo', 'deprecated',
  'throws', 'typedef', 'link', 'file', 'fileoverview', 'private', 'public', 'override', 'ts',
  'jest', 'claude', 'anthropic',
]);

const CUE_NAME_RE = /\b(?:[Ww]ith|[Ff]rom|[Tt]old|[Ee]mail(?:ed)? to|[Cc]all(?:ed)?|[Aa]sked|[Mm]et)\s+((?:[A-Z][a-z]+)(?:\s+[A-Z][a-z]+){1,2})\b/g;
const TITLE_RE = /\b(?:Mr|Mrs|Ms|Dr)\.?\s+([A-Z][a-z]+)/g;
const MENTION_RE = /(?<![\w.@/])@([A-Za-z][\w-]{2,})(\/)?/g;

// True when the text appears to name a person. Never returns or stores the name itself.
function detectPeople(text) {
  const s = String(text || '');
  if (!s) return false;
  for (const m of s.matchAll(CUE_NAME_RE)) {
    if (!m[1].split(/\s+/).some((w) => NOT_A_NAME.has(w.toLowerCase()))) return true;
  }
  for (const m of s.matchAll(TITLE_RE)) {
    if (!NOT_A_NAME.has(m[1].toLowerCase())) return true;
  }
  for (const m of s.matchAll(MENTION_RE)) {
    if (!m[2] && !NOT_A_MENTION.has(m[1].toLowerCase())) return true;
  }
  return false;
}

// Sorted, de-duplicated tags. Fails closed: any error yields private/unclassified.
function tagsFor(input, topics) {
  try {
    const tags = matchTopics(input, topics).map((t) => PRIVATE_PREFIX + t);
    if (detectPeople(input && input.text)) tags.push(PEOPLE_TAG);
    return [...new Set(tags)].sort();
  } catch (err) {
    console.error(`[private-topics] tagger failed, marking unclassified: ${err && err.message}`);
    return [UNCLASSIFIED_TAG];
  }
}

function isPrivate(tags) {
  return Array.isArray(tags) && tags.some((t) => typeof t === 'string' && t.startsWith(PRIVATE_PREFIX));
}

function renderTagsLine(tags) {
  const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
  return list.length ? `Tags: ${list.join(' ')}` : '';
}

// Union of every `Tags:` line in a note (notes are append-only, so the set grows by new lines).
function parseTagsFromNote(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/^Tags:[ \t]*(.*)$/gm)) {
    for (const tok of m[1].split(/\s+/)) if (tok) out.add(tok);
  }
  return [...out].sort();
}

// The one supported exclusion check for public consumers (Outreach FF-3).
function isPrivateNote(noteText) {
  return isPrivate(parseTagsFromNote(noteText));
}

module.exports = {
  DEFAULT_PRIVATE_TOPICS, PRIVATE_PREFIX, PEOPLE_TAG, UNCLASSIFIED_TAG,
  loadPrivateTopics, matchTopics, detectPeople, tagsFor, isPrivate,
  renderTagsLine, parseTagsFromNote, isPrivateNote,
};
