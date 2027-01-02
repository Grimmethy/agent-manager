'use strict';

// Pure module: decides whether a diff with code changes needs a test, based on
// repo-local test coverage and a handful of override rules. No I/O, no model
// calls -- `listFiles` is injected so the caller (and tests) control where
// test files actually live.

const DOC_EXTENSIONS = new Set(['.md', '.json', '.yml', '.yaml', '.css', '.html', '.txt']);
const NON_CODE_STATUSES = new Set(['deleted', 'renamed']);
const TEST_NAME_PATTERNS = [/\.test\./, /_test\./, /^test_/];
const TEST_FOLDER_PATTERNS = [/\/tests\//, /\/test\//];

function isTestFilePath(p) {
  const base = p.split('/').pop();
  if (TEST_NAME_PATTERNS.some((re) => re.test(base))) return true;
  if (TEST_FOLDER_PATTERNS.some((re) => re.test(p))) return true;
  return false;
}

function isDocsOnly(changedFiles) {
  return changedFiles.every((f) => DOC_EXTENSIONS.has(extOf(f.path)) || NON_CODE_STATUSES.has(f.status));
}

function extOf(p) {
  const i = p.lastIndexOf('.');
  return i < 0 ? '' : p.slice(i);
}

function dirOf(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

// The names in a folder of the repo. `dir` is repo-relative ('src', 'src/api', '' for the root) or already absolute (the Python branch passes repoRoot itself).
// 2026-11-30: this read `dir` relative to the PROCESS folder and let a missing folder throw. Review runs from the core checkout for every project, so a diff that
// touched web/lost-work.js of feature-forge threw "ENOENT: scandir 'web'" and src/api/client.ts of PF-Client-Portal threw "scandir 'src/api'"; a folder that happened to
// exist in the core checkout was answered from the wrong repo. A folder that cannot be read has no tests to follow: [] (the file is then not asked for a test).
function defaultListFiles(repoRoot) {
  const fs = require('node:fs');
  const path = require('node:path');
  return (dir) => {
    const d = String(dir || '');
    const abs = path.isAbsolute(d) ? d : path.join(String(repoRoot || ''), d);
    if (!repoRoot && !path.isAbsolute(d)) return [];       // no repo root: never read the process folder by accident
    try { return fs.readdirSync(abs); } catch { return []; }
  };
}

// For .js/.ts: does the same folder contain a file with the same extension
// whose name includes `.test.`?  For .py: does the repo root contain a
// `tests/` or `test/` folder with a `test_*.py` file?
function hasTestsForKind(filePath, repoRoot, listFiles) {
  const ext = extOf(filePath);
  const folder = dirOf(filePath);
  if (ext === '.py') {
    const rootFiles = listFiles(repoRoot);
    const hasTestDir = rootFiles.some(
      (n) => (n === 'tests' || n === 'test') && !filePath.startsWith(`${n}/`),
    );
    if (!hasTestDir) return false;
    const sub = rootFiles.find((n) => n === 'tests' || n === 'test');
    if (!sub) return false;
    const subFiles = listFiles(`${repoRoot}/${sub}`);
    return subFiles.some((n) => /^test_.*\.py$/.test(n));
  }
  if (ext === '.js' || ext === '.ts' || ext === '.mjs') {
    const files = listFiles(folder);
    if (files.some((n) => extOf(n) === ext && /\.test\./.test(n))) return true;
    // code-characters layout: viewer/<name>.mjs keeps its tests in the repo's tests/ folder as tests/<name>.test.mjs
    return ext === '.mjs' && listFiles('tests').some((n) => /\.test\.mjs$/.test(n));
  }
  return false;
}

function isCoveredByExistingTest(filePath, folder, listFiles) {
  const base = filePath.split('/').pop(); // e.g. "foo.js"
  const nameWithoutExt = base.slice(0, base.lastIndexOf('.')); // e.g. "foo"
  // Python keeps its tests in the repo's tests/ or test/ folder as test_<name>.py: a modified status.py with tests/test_status.py is covered too (2026-11-30: without
  // this every modified Python file of a repo with a tests folder was asked for a test, e.g. server/core/filing.py of feature-forge, which has tests/test_filing.py).
  if (extOf(filePath) === '.py') {
    return ['tests', 'test'].some((d) => listFiles(d).some((n) => n === `test_${nameWithoutExt}.py` || n === `${nameWithoutExt}_test.py`));
  }
  // code-characters layout: viewer/<name>.mjs is covered by tests/<name>.test.mjs in the repo's tests/ folder
  if (extOf(filePath) === '.mjs' && listFiles('tests').some((n) => n === `${nameWithoutExt}.test.mjs`)) return true;
  const files = listFiles(folder);
  return files.some((n) => {
    if (!/\.test\./.test(n)) return false;
    const before = n.slice(0, n.indexOf('.test.'));
    return before === nameWithoutExt;
  });
}

function testCoverageVerdict({ changedFiles, taskText, repoRoot, listFiles }) {
  // Rule 1: only docs/config/data/styles or deleted/renamed -> no code change
  if (isDocsOnly(changedFiles)) {
    return { needsTest: false, files: [], reason: 'no code change' };
  }

  // Rule 2: diff touches a test file -> brings a test
  if (changedFiles.some((f) => isTestFilePath(f.path))) {
    return { needsTest: false, files: [], reason: 'the diff brings a test' };
  }

  // Rule 3: taskText override
  if (taskText) {
    const lines = taskText.split('\n');
    for (const line of lines) {
      if (line.startsWith('Tests: none needed because ')) {
        return { needsTest: false, files: [], reason: line.slice('Tests: none needed because '.length) };
      }
    }
  }

  // Rule 4 & 5: filter by kind coverage and existing-test match
  const list = listFiles || defaultListFiles(repoRoot);
  const remaining = [];
  for (const f of changedFiles) {
    if (NON_CODE_STATUSES.has(f.status)) continue;
    if (DOC_EXTENSIONS.has(extOf(f.path))) continue;
    if (isTestFilePath(f.path)) continue;
    if (!hasTestsForKind(f.path, repoRoot, list)) continue; // Rule 4: no kind coverage -> skip
    if (f.status === 'modified' && isCoveredByExistingTest(f.path, dirOf(f.path), list)) continue; // Rule 5
    remaining.push(f.path);
  }

  // Rule 6: anything left needs a test
  if (remaining.length === 0) {
    return { needsTest: false, files: [], reason: 'all files covered by existing tests' };
  }

  const first = remaining[0];
  const folder = dirOf(first);
  const filesList = list(folder);
  let patternFile = null;
  for (const n of filesList) {
    if (/\.test\./.test(n)) { patternFile = n; break; }
  }
  const reason = patternFile
    ? `${first} needs a test; see ${patternFile} in the same folder for the pattern`
    : `${first} needs a test`;

  return { needsTest: true, files: remaining, reason };
}

module.exports = { defaultListFiles, testCoverageVerdict };
