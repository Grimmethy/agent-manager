'use strict';

// Comment-aware importer search: which files import a given module.
//
// The default candidate list is `git grep -l -F -e <stem> --` run in repoRoot: a file that does not contain the stem cannot import the module.
// Each candidate has its comments stripped first, so a mention inside a comment does not count. A file counts only when a real import form
// names the module: JS `import ... from`, bare `import`, `require(...)` or `import(...)` with a relative specifier; Python `from x import` or `import x`.
//
// Git errors are not swallowed: exit status 1 means no match and returns an empty list, anything else is rethrown, so a failed search cannot
// look like "no importers".
// Known limit: the JS stripper does not recognise regex literals, so a quote or comment marker inside a regex literal can mis-strip one line.

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const JS_SPEC_RES = [
  /\bimport\s+(?:[\w$*{}\s,]+?\s+from\s+)?['"]([^'"\n]+)['"]/g,
  /\brequire\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
];
const PY_FROM_RE = /^[ \t]*from[ \t]+([\w.]+)[ \t]+import\b/gm;
const PY_IMPORT_RE = /^[ \t]*import[ \t]+([\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*)/gm;

function defaultListCandidates(stem, repoRoot) {
  try {
    return execFileSync('git', ['grep', '-l', '-F', '-e', stem, '--'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
    }).split('\n').filter(Boolean);
  } catch (e) {
    if (e && e.status === 1) return [];
    throw e;
  }
}

function defaultReadFile(file, repoRoot) {
  return fs.readFileSync(path.join(repoRoot, file), 'utf8');
}

// Blank out comments (newlines kept, so line structure survives). String literals are copied through untouched,
// so a comment marker inside a string does not start a comment.
function stripJs(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i += 1; }
    } else if (c === '/' && d === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i += 1; }
      if (i < n) { out += '  '; i += 2; }
    } else if (c === '"' || c === "'" || c === '`') {
      out += c;
      i += 1;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n) { out += src[i] + src[i + 1]; i += 2; continue; }
        out += src[i];
        i += 1;
      }
      if (i < n && src[i] === c) { out += c; i += 1; }
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

function stripPython(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '#') {
      while (i < n && src[i] !== '\n') { out += ' '; i += 1; }
    } else if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      if (src.startsWith(triple, i)) {
        const end = src.indexOf(triple, i + 3);
        const stop = end < 0 ? n : end + 3;
        out += src.slice(i, stop);
        i = stop;
      } else {
        out += c;
        i += 1;
        while (i < n && src[i] !== c && src[i] !== '\n') {
          if (src[i] === '\\' && i + 1 < n) { out += src[i] + src[i + 1]; i += 2; continue; }
          out += src[i];
          i += 1;
        }
        if (i < n && src[i] === c) { out += c; i += 1; }
      }
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

function stripComments(text, isPy) {
  return isPy ? stripPython(text) : stripJs(text);
}

function lastSegment(name) { return name.split('.').pop(); }

function specStem(spec) { return path.posix.basename(spec).replace(/\.(?:[cm]?jsx?|tsx?)$/, ''); }

function hasImport(code, stem, isPy) {
  if (isPy) {
    for (const m of code.matchAll(PY_FROM_RE)) if (lastSegment(m[1]) === stem) return true;
    for (const m of code.matchAll(PY_IMPORT_RE)) {
      for (const part of m[1].split(',')) {
        if (lastSegment(part.trim().split(/[ \t]+as[ \t]+/)[0]) === stem) return true;
      }
    }
    return false;
  }
  for (const re of JS_SPEC_RES) {
    for (const m of code.matchAll(re)) {
      if (m[1].startsWith('.') && specStem(m[1]) === stem) return true;
    }
  }
  return false;
}

/**
 * Files (repo-relative) that import the module at modulePath.
 * opts.listCandidates(stem, repoRoot) -> file list; opts.readFile(file, repoRoot) -> source text.
 */
function findImporters(modulePath, repoRoot, opts = {}) {
  const listCandidates = opts.listCandidates || defaultListCandidates;
  const readFile = opts.readFile || defaultReadFile;
  const stem = path.basename(modulePath, path.extname(modulePath));
  const self = path.normalize(modulePath);
  const importers = [];
  for (const file of listCandidates(stem, repoRoot)) {
    if (path.normalize(file) === self) continue;
    const isPy = /\.py$/.test(file);
    const text = readFile(file, repoRoot);
    const code = stripComments(text, isPy);
    if (hasImport(code, stem, isPy)) importers.push(file);
  }
  return importers;
}

module.exports = { findImporters, stripComments };
