'use strict';
// Quality-floor scanner. Flags diff lines that lower the test or lint bar: added skips,
// added suppressions, deleted test files, and removed assertions. Pure and dependency-free.
// parseChangedFiles is required lazily because adhoc-diff-sanity.js loads this module
// and only sets its module.exports at the end of the file.

const REMOVED_ASSERTION_NET = 2;
const TEST_FILE_PATTERNS = [/\.test\.js$/, /\.test\.mjs$/, /(^|\/)test_[^/]*\.py$/, /_test\.py$/, /\.spec\.[^/]+$/];
const EXEMPT_PREFIXES = ['fixtures/', 'vendor/', 'node_modules/'];
const SKIP_PATTERNS = ['.skip(', 'xit(', 'xdescribe(', 'it.todo(', 'test.skip', '@unittest.skip', 'pytest.mark.skip', '@pytest.mark.xfail'];
const SUPPRESSION_PATTERNS = ['eslint-disable', '@ts-ignore', '@ts-expect-error', '# noqa', '# type: ignore', '// nolint', '/* istanbul ignore'];
const ASSERTION_PATTERNS = ['assert', 'expect(', 'assert_eq', 'self.assert'];
const GENERATED_MARKERS = ['@generated', 'DO NOT EDIT'];
const INTENT_RE = /\b(remove|skip|rename|rewrite)\b/i;
const HEADER_RE = /^(index |--- |\+\+\+ |old mode |new mode |similarity |rename |copy |Binary files )/;

function hasPattern(text, pat) {
  const needsBoundary = /\w/.test(pat[0]);
  let from = 0;
  for (;;) {
    const i = text.indexOf(pat, from);
    if (i < 0) return false;
    if (!needsBoundary || i === 0 || !/\w/.test(text[i - 1])) return true;
    from = i + 1;
  }
}

const matchesAny = (text, pats) => pats.some((p) => hasPattern(text, p));
const isTestFile = (p) => TEST_FILE_PATTERNS.some((re) => re.test(p));
const isExemptPath = (p) => EXEMPT_PREFIXES.some((pre) => p.startsWith(pre) || p.includes('/' + pre));
const isAssertion = (text) => matchesAny(text, ASSERTION_PATTERNS);
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

// Paths the task names in a sentence that also says remove / skip / rename / rewrite.
function intentNamedPaths(task) {
  const text = [task.title, task.rawText, task.promptContext && task.promptContext.rawText]
    .filter(Boolean).join('\n');
  const names = [];
  for (const sentence of text.split(/\n|;|\.\s/)) {
    if (!INTENT_RE.test(sentence)) continue;
    for (const m of sentence.matchAll(/[\w./-]+\.\w+/g)) names.push(m[0].replace(/^\.\//, ''));
  }
  return names;
}

// Splits a unified diff into per-file sections with new-side and old-side line numbers.
// A hunk body line before any @@ header throws, so a malformed diff fails closed.
function parseSections(rawDiff) {
  const lines = String(rawDiff || '').split('\n');
  const sections = [];
  let cur = null;
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    const head = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (head) {
      cur = { aPath: head[1], path: head[2], isNew: false, isDelete: false, generated: false, added: [], removed: [] };
      sections.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      inHunk = true;
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      continue;
    }
    if (GENERATED_MARKERS.some((m) => line.includes(m))) cur.generated = true;
    if (!inHunk) {
      if (/^new file mode /.test(line)) cur.isNew = true;
      else if (/^deleted file mode /.test(line)) cur.isDelete = true;
      else if (line === '' || HEADER_RE.test(line)) { /* header line */ }
      else if (/^[ +-]/.test(line)) throw new Error(`malformed diff: hunk body before @@ header in ${cur.path}`);
      continue;
    }
    if (line.startsWith('+')) {
      cur.added.push({ line: newNo, text: line.slice(1) });
      newNo++;
    } else if (line.startsWith('-')) {
      cur.removed.push({ line: oldNo, text: line.slice(1) });
      oldNo++;
    } else if (line.startsWith('\\')) {
      /* "\ No newline at end of file" */
    } else {
      oldNo++;
      newNo++;
    }
  }
  return sections;
}

// A deleted test file is a move, not a deletion, when a created or edited file has the
// same basename and the same assertion count as the deleted lines.
function movedFrom(del, sections) {
  const base = baseName(del.path);
  const n = del.assertRemoved.length;
  return sections.some((a) => a !== del && a.kind !== 'delete' && baseName(a.path) === base && a.assertAdded.length === n);
}

function floorViolations(rawDiff, opts = {}) {
  const task = opts.task || {};
  const { parseChangedFiles } = require('./adhoc-diff-sanity.js');
  const kinds = new Map(parseChangedFiles(rawDiff).map((f) => [f.path, f.kind]));
  const sections = parseSections(rawDiff);
  for (const s of sections) {
    if (s.isDelete) s.path = s.aPath;
    s.kind = kinds.get(s.path) || (s.isDelete ? 'delete' : s.isNew ? 'create' : 'edit');
    s.assertRemoved = s.removed.filter((l) => isAssertion(l.text));
    s.assertAdded = s.added.filter((l) => isAssertion(l.text));
  }

  const named = intentNamedPaths(task);
  const isNamed = (p) => named.some((t) => p === t || p.endsWith('/' + t));
  const findings = [];
  for (const s of sections) {
    if (isExemptPath(s.path) || s.generated || isNamed(s.path)) continue;
    const testFile = isTestFile(s.path);
    if (s.kind === 'delete') {
      if (testFile && !movedFrom(s, sections)) {
        findings.push({ kind: 'deleted-test-file', file: s.path, line: 0, text: s.path });
      }
      continue;
    }
    for (const l of s.added) {
      if (testFile && matchesAny(l.text, SKIP_PATTERNS)) {
        findings.push({ kind: 'added-skip', file: s.path, line: l.line, text: l.text });
      }
      if (matchesAny(l.text, SUPPRESSION_PATTERNS)) {
        findings.push({ kind: 'added-suppression', file: s.path, line: l.line, text: l.text });
      }
    }
    if (testFile && s.kind === 'edit') {
      const net = s.assertRemoved.length - s.assertAdded.length;
      if (net >= REMOVED_ASSERTION_NET) {
        const first = s.assertRemoved[0];
        findings.push({ kind: 'removed-assertions', file: s.path, line: first.line, text: first.text });
      }
    }
  }
  return findings;
}

module.exports = { floorViolations, REMOVED_ASSERTION_NET, TEST_FILE_PATTERNS, EXEMPT_PREFIXES };
