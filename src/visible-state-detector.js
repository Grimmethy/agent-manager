'use strict';

// FF-4: plan-time P-5 detector. A plan (or a diff) that adds state a person would ask about
// (a state file, a ledger / jsonl, a queue folder, a record field holding a status, count or
// timestamp) must name where it shows at 375 px, or say why no person would ask.
// Pure string functions: no I/O, no timers, no model calls.
// checkP5Diff is for the review side (FF-3) and is deliberately not called from anywhere yet.

const VERB_RE = /\b(creat\w*|new|add\w*|introduc\w*)\b/i;
const STATE_DIR_RE = /\.local\/state|(?:^|[\s`'"(/])state\/[\w.-]+/i;
const LEDGER_RE = /\.jsonl\b|\bledger\b/i;
const QUEUE_RE = /\bqueue (?:folder|dir(?:ectory)?|state)\b|\bqueue\/[\w-]+/i;
const FIELD_RE = /\bfield\b/i;
const FIELD_KIND_RE = /\b(?:status|count|counter|timestamp)\b|\b\w+_at\b|\b\w+At\b/i;
const SKIP_LINE_RE = /\bexisting\b|\.test\.js|\bfixtures?\b/i;

// [{ kind, evidence }] for a plan body that is already stripped of its Principles section.
function detectInPlan(planBody) {
  const hits = [];
  const add = (kind, line) => {
    if (!hits.some((h) => h.kind === kind)) hits.push({ kind, evidence: line.trim().slice(0, 160) });
  };
  for (const line of String(planBody || '').split('\n')) {
    if (!VERB_RE.test(line) || SKIP_LINE_RE.test(line) || /^\s*P-\d+\s*:/.test(line)) continue;
    if (STATE_DIR_RE.test(line)) add('state-file', line);
    if (LEDGER_RE.test(line)) add('ledger', line);
    if (QUEUE_RE.test(line)) add('queue', line);
    if (FIELD_RE.test(line) && FIELD_KIND_RE.test(line)) add('record-field', line);
  }
  return hits;
}

const SKIP_PATH_RE = /(^|\/)(tests?|fixtures?|docs?|templates|static)\/|\.test\.|\.md$|\.html$|\.css$/i;
const KEY_RE = /^\+\s*['"]?(\w*(?:status|count|timestamp|_at))['"]?\s*[:=]/i;

// Same shape, from a unified diff. Tests, fixtures, docs and UI paths are ignored.
function detectInDiff(diffText) {
  const hits = [];
  const add = (kind, file, line) => {
    if (!hits.some((h) => h.kind === kind && h.evidence.startsWith(file))) hits.push({ kind, evidence: `${file}: ${line.replace(/^\+\s*/, '').trim().slice(0, 140)}` });
  };
  const files = [];
  for (const line of String(diffText || '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git')) files.push({ path: '', isNew: false, added: [], seen: [] });
    const f = files[files.length - 1];
    if (!f) continue;
    if (line.startsWith('new file mode') || line.startsWith('--- /dev/null')) f.isNew = true;
    else if (line.startsWith('+++ ')) f.path = line.replace(/^\+\+\+ (?:b\/)?/, '').trim();
    else if (line.startsWith('+')) f.added.push(line);
    else if (line.startsWith('-') || line.startsWith(' ')) f.seen.push(line.slice(1));
  }
  for (const f of files) {
    if (!f.path || f.path === '/dev/null' || SKIP_PATH_RE.test(f.path)) continue;
    const before = f.seen.join('\n');
    for (const line of f.added) {
      if (/\.local['",\s/]+state|\.local\/state/.test(line)) add('state-file', f.path, line);
      if (/\.jsonl\b|ledger[\w-]*\.json\b/i.test(line)) add('ledger', f.path, line);
      if (f.isNew && /appendFile(?:Sync)?\s*\(/.test(line)) add('ledger', f.path, line);
      if (f.isNew && /['"]queue['"]\s*,\s*['"][\w-]+['"]|\bqueue\/[\w-]+/.test(line)) add('queue', f.path, line);
      const key = !f.isNew && line.match(KEY_RE);
      if (key && !new RegExp(`\\b${key[1]}\\b`).test(before)) add('record-field', f.path, line);
    }
  }
  return hits;
}

const SHOWS_RE = /^shows in\s+(\S.*)$/i;
const NO_ASK_RE = /^no person would ask\s*:?\s*(\S.*)$/i;
const PLACE_RE = /\b(tab|card|strip|row|panel|section|page|modal|list|line|column|badge|detail)\b/i;

// hits from the detector, answer = the text after 'P-5:' (or undefined). { ok, message, place?, reason? }
function checkP5(hits, answer) {
  if (!hits || !hits.length) return { ok: true };
  const what = hits.map((h) => `${h.kind} (${h.evidence})`).join('; ');
  const text = String(answer || '').trim();
  const forms = "write 'P-5: shows in <tab, card or strip line, one column at 375 px>' or 'P-5: no person would ask: <reason>'";
  if (!text) return { ok: false, message: `This plan adds new state a person would ask about: ${what}. The Principles section has no P-5 line; ${forms}.` };
  const no = text.match(NO_ASK_RE);
  if (no) return { ok: true, reason: no[1].trim() };
  const shows = text.match(SHOWS_RE);
  if (shows && PLACE_RE.test(shows[1])) return { ok: true, place: shows[1].trim() };
  return { ok: false, message: `This plan adds new state (${what}) but its P-5 answer '${text.slice(0, 120)}' names no UI place; ${forms}.` };
}

// Review-side check (not wired yet). addedUiLines: the diff's added UI lines; uiHasLabel(place) says
// whether the place already exists on the base. Fails when the named place is neither in the diff nor already present.
function checkP5Diff(hits, answer, { addedUiLines = [], uiHasLabel = () => false } = {}) {
  const base = checkP5(hits, answer);
  if (!base.ok || !base.place) return base;
  const place = base.place.split(',')[0].replace(/^(?:the|a|an)\s+/i, '').trim().toLowerCase();
  const inDiff = addedUiLines.some((l) => String(l).toLowerCase().includes(place));
  if (inDiff) return { ok: true, place: base.place };
  if (uiHasLabel(base.place)) return { ok: false, message: `P-5 names '${base.place}' but it already existed and the diff adds nothing to it.` };
  return { ok: false, message: `P-5 names '${base.place}' but the diff adds no UI line for it.` };
}

module.exports = { detectInPlan, detectInDiff, checkP5, checkP5Diff };
