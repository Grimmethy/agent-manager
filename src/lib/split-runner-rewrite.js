'use strict';

// A split piece that names pytest for a repo that has no pytest can never be met: its
// draft stops with 'missing prerequisite'. Before a split's pieces are queued, a piece's
// `python -m pytest <file.py> ...` command is rewritten to `python3 -m unittest <module>`
// and its prose word `pytest` to `unittest` -- but only when frameworkAvailability (the
// single owner of the runner decision) reports pytest unavailable for that file. A repo
// that has pytest is left alone. Any doubt (no repo root, a throwing check) keeps the text.

const { frameworkAvailability } = require('./test-framework.js');

const PYTEST_CMD_RE = /`python3?\s+-m\s+pytest\s+([^\s`:=-][^\s`:=]*\.py)(?:\s[^`]*)?`/g;
const PY_FILE_RE = /[\w./-]+\.py\b/;

function moduleOf(file) {
  return file.replace(/^\.\//, '').replace(/\.py$/, '').replace(/\//g, '.');
}

function withUnittestRunner(text, repoRoot) {
  const src = String(text == null ? '' : text);
  if (!/\bpytest\b/.test(src) || typeof repoRoot !== 'string' || !repoRoot) return src;
  try {
    let out = src.replace(PYTEST_CMD_RE, (whole, file) => {
      const a = frameworkAvailability(repoRoot, file, 'pytest');
      if (!a || a.ok !== false) return whole;
      return '`python3 -m unittest ' + moduleOf(file) + '`';
    });
    const firstPy = (out.match(PY_FILE_RE) || [])[0];
    if (firstPy) {
      const a = frameworkAvailability(repoRoot, firstPy, 'pytest');
      if (a && a.ok === false) out = out.replace(/\bpytest\b/g, 'unittest');
    }
    return out;
  } catch {
    return src;
  }
}

module.exports = { withUnittestRunner, moduleOf };
