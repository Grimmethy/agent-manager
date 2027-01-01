'use strict';

// The absence-claim lookup (agent-manager, step 1 of 3). A REJECT reason can say that a named function, class, method or constant "has no such" or
// "does not exist" in a file. This module reads that claim and looks the name up in the file on disk, with the lines the diff adds to that file
// appended after it. It is pure: no model call, no process spawn, no writes. Nothing calls it yet; callers adopt it in step 2.

const fs = require('node:fs');
const path = require('node:path');

const PHRASE = /\b(?:has no such|does not exist|doesn't exist|non-existent)\b/i;
const FILE = /((?:[\w.-]+\/)*[\w.-]+\.(?:jsx|tsx|mjs|cjs|js|ts|py))(?!\w)/;
const STOP_WORDS = new Set(['function', 'class', 'method', 'const', 'let', 'var', 'def', 'constant', 'symbol', 'name', 'the', 'a', 'an', 'it', 'this', 'there', 'no', 'such']);
const HISTORY_FOUND = /^review-claim-lookup name=(\S+) file=(\S+) status=found line=\d+ kind=\S+$/;

// The claimed name and file of an absence claim, or null when the reason carries none of the four phrases.
// `file` is null when no path is present. `name` is null when no name can be read.
function parseAbsenceClaim(reason) {
  const text = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  const phrase = PHRASE.exec(text);
  if (!phrase) return null;
  const fileMatch = FILE.exec(text);
  return { name: nameOf(text, phrase), file: fileMatch ? fileMatch[1] : null };
}

// The name: a backticked identifier first, then the identifier just before the phrase, then (for "has no such") the one after it.
function nameOf(text, phrase) {
  const ticked = /`([A-Za-z_$][\w$]*)`/.exec(text);
  if (ticked) return ticked[1];
  const before = text.slice(0, phrase.index).match(/(?<![\w$./-])([A-Za-z_$][\w$]*)\W*$/);
  if (before && !STOP_WORDS.has(before[1].toLowerCase())) return before[1];
  if (/^has no such$/i.test(phrase[0])) {
    const after = text.slice(phrase.index + phrase[0].length)
      .match(/^(?:\s+(?:function|class|method|const|let|var|def|constant|symbol))?\s+`?([A-Za-z_$][\w$]*)`?/i);
    if (after) return after[1];
  }
  return null;
}

// Where a lookup is found, or 'not-found', or 'unreadable' when there is no file on disk and the diff adds no lines to it.
// The disk file is scanned first in line order, then the added lines at their new-side line numbers.
function lookupName({ name, file, repoRoot, diff } = {}) {
  if (!name) return { status: 'not-found' };
  const rel = normalizeRel(file);
  if (!rel) return { status: 'unreadable' };
  const disk = readDisk(repoRoot, rel);
  const added = addedLinesFor(diff, rel);
  if (disk === null && added.length === 0) return { status: 'unreadable' };
  const onDisk = disk === null ? [] : disk.split('\n').map((text, i) => ({ line: i + 1, text }));
  for (const entry of onDisk.concat(added)) {
    const kind = kindOf(entry.text, name);
    if (kind) return { status: 'found', line: entry.line, kind };
  }
  return { status: 'not-found' };
}

// True only when an earlier history line records 'found' for the same name and file.
function hasRecordedFound(history, name, file) {
  if (!Array.isArray(history) || !name) return false;
  const want = file || '-';
  return history.some((line) => {
    const m = typeof line === 'string' ? HISTORY_FOUND.exec(line) : null;
    return !!m && m[1] === name && m[2] === want;
  });
}

// The one history line for a lookup result. A found line also carries its line and kind.
function formatHistoryLine({ name, file, status, line, kind } = {}) {
  const head = `review-claim-lookup name=${name} file=${file || '-'} status=${status}`;
  return status === 'found' ? `${head} line=${line} kind=${kind}` : head;
}

function normalizeRel(file) {
  if (typeof file !== 'string') return null;
  const rel = file.trim().replace(/^\.\//, '');
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return null;
  return rel;
}

function readDisk(repoRoot, rel) {
  if (typeof repoRoot !== 'string' || !repoRoot) return null;
  try {
    return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  } catch (_) {
    return null;
  }
}

// The lines a unified diff adds to `file`, each with its new-side line number.
function addedLinesFor(diff, rel) {
  const out = [];
  if (typeof diff !== 'string' || !rel) return out;
  let current = null;
  let newLine = 0;
  for (const raw of diff.split('\n')) {
    const header = raw.match(/^\+\+\+ (?:b\/)?(.+)$/);
    if (header) {
      current = header[1].trim();
      newLine = 0;
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (current !== rel || newLine === 0) continue;
    if (raw.startsWith('+')) {
      out.push({ line: newLine, text: raw.slice(1) });
      newLine += 1;
    } else if (raw.startsWith(' ')) {
      newLine += 1;
    }
  }
  return out;
}

// The first kind of definition of `name` on one line, or null. Kinds: function, class, const, def, constant, method.
function kindOf(text, name) {
  const n = escapeRegExp(name);
  const rules = [
    ['function', new RegExp(`\\bfunction\\s+${n}\\s*\\(`)],
    ['class', new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?class\\s+${n}\\b`)],
    ['const', new RegExp(`\\b(?:const|let|var)\\s+${n}\\b`)],
    ['def', new RegExp(`^\\s*(?:async\\s+)?def\\s+${n}\\s*\\(`)],
    ['constant', new RegExp(`^${n}\\s*=(?!=)`)],
    ['method', new RegExp(`^\\s*(?:(?:static|async|get|set)\\s+)*${n}\\s*\\([^)]*\\)\\s*\\{`)],
    ['method', new RegExp(`^\\s*${n}\\s*:\\s*(?:async\\s+)?function\\b`)],
  ];
  for (const [kind, re] of rules) if (re.test(text)) return kind;
  return null;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = { parseAbsenceClaim, lookupName, hasRecordedFound, formatHistoryLine };
