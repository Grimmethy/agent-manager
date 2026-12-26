'use strict';

const HEADING = 'From the request, word for word';
const PATH_RE = /(?:~\/)?[\w.-]+(?:\/[\w.-]+)*\.[A-Za-z][A-Za-z0-9]*/g;
const BRACE_RE = /\{[^{}\n]*\}/;
const SKIP_RE = /out of scope|do not touch/i;

function filesOf(piece) {
  const f = piece && piece.Files;
  if (Array.isArray(f)) return f.map(String);
  if (typeof f === 'string') return f.split(/[\s,]+/).filter(Boolean);
  return [];
}

function folderOf(path) {
  const clean = path.replace(/^~\//, '');
  const i = clean.lastIndexOf('/');
  return i > 0 ? clean.slice(0, i) : '';
}

function stemOf(path) {
  return path.split('/').pop().replace(/\.[^.]*$/, '');
}

function textOf(piece) {
  return String((piece && piece.text) || '');
}

function namesPath(piece, path) {
  return filesOf(piece).includes(path) || textOf(piece).includes(path);
}

function sharesFolderOrModule(piece, path) {
  const folder = folderOf(path);
  const stem = stemOf(path);
  const hay = [...filesOf(piece), textOf(piece)];
  return hay.some((h) => (folder && h.includes(folder)) || (stem && h.includes(stem)));
}

function scanLines(requestText) {
  const found = [];
  for (const line of requestText.split('\n')) {
    const skipped = SKIP_RE.test(line);
    const brace = (line.match(BRACE_RE) || [''])[0];
    for (const path of line.match(PATH_RE) || []) found.push({ path, brace, skipped });
  }
  return found;
}

// Inserts lines under the heading (creating it if absent), before any closing Files: line.
function addUnderHeading(text, lines) {
  const m = text.match(/(\nFiles:[^\n]*)?\s*$/i);
  const files = m[1] || '';
  const body = text.slice(0, m.index);
  const block = lines.join('\n');
  const h = body.indexOf(HEADING);
  if (h !== -1) {
    const eol = body.indexOf('\n', h);
    const at = eol === -1 ? body.length : eol;
    return body.slice(0, at) + '\n' + block + body.slice(at) + files;
  }
  return body + `\n\n${HEADING}:\n${block}` + files;
}

function checkRequestPaths(requestText, pieces) {
  if (typeof requestText !== 'string') {
    return { pieces, history: ['request path comparison did not run: request text unreadable'] };
  }
  const history = [];
  const out = pieces.map((p) => ({ ...p }));
  const normal = new Map();
  const skipped = new Set();
  for (const e of scanLines(requestText)) {
    if (e.skipped) skipped.add(e.path);
    else if (!normal.has(e.path)) normal.set(e.path, e.brace);
  }
  for (const path of skipped) {
    if (!normal.has(path)) history.push(`skipped ${path}: on an out-of-scope or do-not-touch line`);
  }
  const additions = new Map();
  for (const [path, brace] of normal) {
    if (pieces.some((p) => namesPath(p, path))) continue;
    if (out.length === 0) {
      history.push(`skipped ${path}: no piece to add it to`);
      continue;
    }
    const matched = out.map((_, i) => i).filter((i) => sharesFolderOrModule(pieces[i], path));
    const targets = matched.length ? matched : out.map((_, i) => i);
    const line = `- ${path}${brace ? ' ' + brace : ''}`;
    for (const i of targets) additions.set(i, [...(additions.get(i) || []), line]);
    history.push(`added ${path} to piece ${targets.map((i) => i + 1).join(', ')} from the request`);
  }
  for (const [i, lines] of additions) {
    out[i] = { ...out[i], text: addUnderHeading(textOf(out[i]), lines) };
  }
  return { pieces: out, history };
}

module.exports = { checkRequestPaths };
