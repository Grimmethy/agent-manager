'use strict';

// stall-code-lines.js -- the code lines a stall's stop text names, read from the BASE branch.
// codeLinesFor(facts, repoRoot, opts?) -> { text, included, notFit, notFound, errors, base }
//   text:     the blocks that fit, one per named line, function, test or file, each headed with its file and base branch
//   included: names of the blocks in text
//   notFit:   names of blocks that did not fit CODE_CHARS -- listed by name, never dropped silently
//   notFound: named files not on the base branch, and named functions/tests found in no named file
//   errors:   explicit git or base-branch failures -- never reported as an empty result
// Reads only with git show <base>:<path> run from repoRoot -- never the working folder.
// No timers, watchers, sleep loops or model calls. opts.baseBranch overrides the default branch
// (otherwise git-runner's detectDefaultBranch(repoRoot)).

const { execFileSync } = require('child_process');

const CODE_CHARS = 4000;
const LINE_WINDOW = 20;
const HEAD_LINES = 40;
const BODY_MAX_LINES = 300;

const FILE_LINE_RE = /(?<![\w./-])((?:[\w@.-]+\/)*[\w@.-]+\.(?:js|mjs|cjs|ts|tsx|py|sh|json|jsonl|md|yml|yaml|css|html))(?::(\d+))?(?!\w)/g;
const FUNC_RE = /\bfunction\s+([A-Za-z_$][\w$]*)|\b([A-Za-z_$][\w$]*)\(\)/g;
const TEST_RE = /\btest\s+(?:named\s+)?['"]([^'"\n]+)['"]/g;

function git(repoRoot, args) {
  return execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// A path that is not on the base branch is 'missing'; any other git failure is an 'error'.
function readBase(repoRoot, base, rel) {
  try {
    return { text: git(repoRoot, ['show', `${base}:${rel}`]) };
  } catch (e) {
    const err = String((e && e.stderr) || (e && e.message) || '');
    if (/does not exist in|exists on disk, but not in/.test(err)) return { missing: true };
    return { error: err.trim().split('\n')[0] || 'git show failed' };
  }
}

function resolveBase(repoRoot, opts) {
  if (typeof opts.baseBranch === 'string' && opts.baseBranch.trim()) return { base: opts.baseBranch.trim() };
  try {
    const b = require('./git-runner.js').detectDefaultBranch(repoRoot);
    return b ? { base: String(b) } : { error: 'no default branch found for the repo' };
  } catch (e) {
    return { error: `base branch could not be found: ${String((e && e.message) || e).split('\n')[0]}` };
  }
}

function parseRefs(stopText, namedFiles) {
  const text = String(stopText || '');
  const lineRefs = [];
  const fileNames = [];
  for (const m of text.matchAll(FILE_LINE_RE)) {
    fileNames.push(m[1]);
    if (m[2]) lineRefs.push({ path: m[1], line: Number(m[2]) });
  }
  const named = (Array.isArray(namedFiles) ? namedFiles : []).filter((p) => typeof p === 'string' && p);
  return {
    lineRefs,
    functions: [...new Set(Array.from(text.matchAll(FUNC_RE), (m) => m[1] || m[2]))],
    tests: [...new Set(Array.from(text.matchAll(TEST_RE), (m) => m[1]))],
    named,
    allFiles: [...new Set([...named, ...fileNames])],
  };
}

function declLine(lines, name) {
  const esc = name.split('$').join('\\$');
  const decl = new RegExp(`(?:function\\s+|(?:const|let|var)\\s+)${esc}\\b`);
  const method = new RegExp(`^\\s*(?:async\\s+)?${esc}\\s*\\([^)]*\\)\\s*\\{`);
  const i = lines.findIndex((l) => decl.test(l));
  return i >= 0 ? i : lines.findIndex((l) => method.test(l));
}

function testLine(lines, name) {
  return lines.findIndex((l) => /\btest\s*\(/.test(l) && l.includes(name));
}

// From the declaration line, follow braces to the closing one. Unbounded -> the window after it.
function bodyOf(lines, idx) {
  let depth = 0;
  let opened = false;
  const stop = Math.min(lines.length, idx + BODY_MAX_LINES);
  for (let i = idx; i < stop; i++) {
    for (const ch of lines[i]) {
      if (ch === '{') { depth++; opened = true; } else if (ch === '}') depth--;
    }
    if (opened && depth <= 0) return { start: idx, end: i, bounded: true };
    if (!opened && i - idx >= 2) break;
  }
  return { start: idx, end: Math.min(lines.length - 1, idx + LINE_WINDOW), bounded: false };
}

function block(label, lines, start, end, base, note) {
  const out = [`== ${label} (base ${base}) lines ${start + 1}-${end + 1} ==`];
  for (let i = start; i <= end; i++) out.push(`${i + 1}: ${lines[i]}`);
  if (note) out.push(note);
  return out.join('\n');
}

function codeLinesFor(facts, repoRoot, opts) {
  const f = facts && typeof facts === 'object' ? facts : {};
  const o = opts && typeof opts === 'object' ? opts : {};
  const result = { text: '', included: [], notFit: [], notFound: [], errors: [], base: null };
  const br = resolveBase(repoRoot, o);
  if (br.error) { result.errors.push(br.error); return result; }
  result.base = br.base;
  const refs = parseRefs(f.stopText, f.namedFiles);

  // every named file is read once from the base branch; null means it is not there
  const cache = new Map();
  for (const p of refs.allFiles) {
    const r = readBase(repoRoot, br.base, p);
    if (r.missing) result.notFound.push(p);
    else if (r.error) result.errors.push(`${p}: ${r.error}`);
    cache.set(p, r.text !== undefined ? r.text.split('\n') : null);
  }

  const items = [];
  const anchored = new Set();

  for (const r of refs.lineRefs) {
    const lines = cache.get(r.path);
    if (!lines) continue;
    const name = `${r.path}:${r.line}`;
    if (r.line < 1 || r.line > lines.length) {
      result.errors.push(`${name}: line is past the end of the base file (${lines.length} lines)`);
      continue;
    }
    const idx = r.line - 1;
    const start = Math.max(0, idx - LINE_WINDOW);
    const end = Math.min(lines.length - 1, idx + LINE_WINDOW);
    items.push({ name, text: block(r.path, lines, start, end, br.base) });
    anchored.add(r.path);
  }

  for (const name of refs.functions) {
    let done = false;
    for (const p of refs.allFiles) {
      const lines = cache.get(p);
      if (!lines) continue;
      const idx = declLine(lines, name);
      if (idx < 0) continue;
      const b = bodyOf(lines, idx);
      const note = b.bounded ? null : `(body of ${name} is not bounded within ${BODY_MAX_LINES} lines; showing the declaration and the lines after it)`;
      items.push({ name: `function ${name} in ${p}`, text: block(p, lines, b.start, b.end, br.base, note) });
      anchored.add(p);
      done = true;
      break;
    }
    if (!done) result.notFound.push(`function ${name}`);
  }

  for (const name of refs.tests) {
    let done = false;
    for (const p of refs.allFiles) {
      const lines = cache.get(p);
      if (!lines) continue;
      const idx = testLine(lines, name);
      if (idx < 0) continue;
      const b = bodyOf(lines, idx);
      const note = b.bounded ? null : `(test "${name}" is not bounded within ${BODY_MAX_LINES} lines; showing its first lines)`;
      items.push({ name: `test "${name}" in ${p}`, text: block(p, lines, b.start, b.end, br.base, note) });
      anchored.add(p);
      done = true;
      break;
    }
    if (!done) result.notFound.push(`test "${name}"`);
  }

  // a named file that no line, function or test reference anchored shows its first lines
  for (const p of refs.named) {
    const lines = cache.get(p);
    if (!lines || anchored.has(p)) continue;
    items.push({ name: p, text: block(p, lines, 0, Math.min(lines.length - 1, HEAD_LINES - 1), br.base) });
  }

  // whole blocks only: a block that does not fit is listed by name in notFit
  let used = 0;
  const parts = [];
  for (const it of items) {
    const add = it.text.length + (parts.length ? 2 : 0);
    if (used + add > CODE_CHARS) { result.notFit.push(it.name); continue; }
    used += add;
    parts.push(it.text);
    result.included.push(it.name);
  }
  result.text = parts.join('\n\n');
  return result;
}

module.exports = { codeLinesFor, CODE_CHARS, LINE_WINDOW };
