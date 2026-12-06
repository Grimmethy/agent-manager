'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const { extractTaskPoints } = require('./extract-task-points');

// Words too generic to count as evidence on their own.
const GENERIC = new Set([
  'email', 'user', 'users', 'add', 'adds', 'added', 'test', 'tests', 'support',
  'feature', 'function', 'module', 'file', 'files', 'code', 'change', 'changes',
  'make', 'create', 'update', 'updates', 'the', 'and', 'with', 'that', 'this',
  'should', 'must', 'when', 'from', 'into', 'each', 'point', 'task', 'new', 'use',
  'using', 'allow', 'option', 'field', 'value', 'data', 'return', 'returns',
  'check', 'handle', 'name', 'list', 'current', 'existing', 'will', 'then',
  'they', 'have', 'been', 'some', 'also', 'only', 'other'
]);

const DEFER_RE = /defer(?:red)?\s+(?:the\s+)?wir(?:e|ing)|wiring\s+(?:is\s+|of\s+\S+\s+is\s+)?(?:deferred|out of scope|later)|do not wire|not wired (?:yet|in this task)/i;
const TEST_RE = /(^|\/)test\/|\.test\.[cm]?js$|\.spec\.[cm]?js$/;

function isTestFile(file) {
  return TEST_RE.test(file || '');
}

function isCommentLine(text) {
  const s = text.trim();
  return s.startsWith('//') || s.startsWith('/*') || s.startsWith('*') || s.startsWith('#');
}

// Returns added lines (with file, new-side line number, hunk id) and the new files in the diff.
function parseDiff(diff) {
  const added = [];
  const newFiles = [];
  const lines = String(diff || '').split('\n');
  let file = null;
  let newLine = 0;
  let hunk = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('--- ')) {
      const next = lines[i + 1] || '';
      if (line.trim() === '--- /dev/null' && next.startsWith('+++ ')) {
        const p = next.slice(4).trim().replace(/^b\//, '');
        if (p !== '/dev/null') newFiles.push(p);
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim().replace(/^b\//, '');
      file = p === '/dev/null' ? null : p;
      hunk += 1;
      continue;
    }
    const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (h) {
      newLine = parseInt(h[1], 10);
      hunk += 1;
      continue;
    }
    if (line.startsWith('+')) {
      added.push({ file, line: newLine, hunk, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith(' ')) {
      newLine += 1;
      hunk += 1;
    } else if (line.startsWith('-')) {
      hunk += 1;
    }
  }
  return { added, newFiles };
}

// Distinctive identifiers from a point: backticked/quoted strings, camelCase, kebab/snake, file-like tokens.
function identifierMatchers(text) {
  const ids = new Set();
  for (const m of text.matchAll(/`([^`]+)`/g)) ids.add(m[1].trim());
  for (const m of text.matchAll(/"([^"]+)"/g)) ids.add(m[1].trim());
  for (const tok of text.match(/[A-Za-z_][\w.-]*/g) || []) {
    const t = tok.replace(/[.-]+$/, '');
    const camel = /[a-z][A-Z]/.test(t);
    const joined = /[_-]/.test(t);
    const fileLike = /\.(js|ts|json|md)$/.test(t);
    if (t.length >= 3 && (camel || joined || fileLike)) ids.add(t);
  }
  return [...ids].filter(Boolean);
}

// Non-generic plain words (outside backticks/quotes) of length 4+.
function distinctiveWords(text) {
  const stripped = String(text).replace(/`[^`]*`/g, ' ').replace(/"[^"]*"/g, ' ');
  const words = stripped.toLowerCase().match(/[a-z]{4,}/g) || [];
  return [...new Set(words.filter((w) => !GENERIC.has(w)))];
}

function classifyPoint(point, added) {
  const ids = identifierMatchers(point.text);
  const words = distinctiveWords(point.text);
  let prodIdHit = null;
  let testIdHit = null;

  for (const a of added) {
    if (isCommentLine(a.text)) continue;
    const term = ids.find((id) => a.text.includes(id));
    if (!term) continue;
    if (isTestFile(a.file)) {
      if (!testIdHit) testIdHit = { file: a.file, line: a.line };
    } else if (!prodIdHit) {
      prodIdHit = { file: a.file, line: a.line };
    }
  }
  if (prodIdHit) return { level: 'built', evidence: `${prodIdHit.file}:${prodIdHit.line}` };

  // Two distinct distinctive words added in the same hunk of non-test code.
  const hunks = new Map();
  let wordEvidence = null;
  for (const a of added) {
    if (isCommentLine(a.text) || isTestFile(a.file)) continue;
    const toks = new Set(a.text.toLowerCase().match(/[a-z]{4,}/g) || []);
    const hitWords = words.filter((w) => toks.has(w));
    if (!hitWords.length) continue;
    if (!wordEvidence) wordEvidence = `${a.file}:${a.line}`;
    const h = hunks.get(a.hunk) || { words: new Set(), ev: `${a.file}:${a.line}` };
    hitWords.forEach((w) => h.words.add(w));
    hunks.set(a.hunk, h);
    if (h.words.size >= 2) return { level: 'built', evidence: h.ev };
  }

  if (testIdHit) return { level: 'partly', evidence: `${testIdHit.file}:${testIdHit.line}` };
  if (wordEvidence) return { level: 'partly', evidence: wordEvidence };
  return { level: 'not built', evidence: '' };
}

// New non-test src/ modules with no git-grep caller outside their own test file.
function findUnwired(newFiles, taskText, worktree) {
  const files = [];
  if (DEFER_RE.test(taskText)) return { files, skipped: null };
  const candidates = newFiles.filter((f) => /^src\//.test(f) && /\.js$/.test(f) && !isTestFile(f));
  if (!candidates.length) return { files, skipped: null };
  if (!worktree) return { files, skipped: 'Wiring check skipped: no worktree given.' };

  for (const f of candidates) {
    const base = path.basename(f, '.js');
    let out = '';
    try {
      out = execFileSync('git', ['grep', '-l', '-F', '--', base], {
        cwd: worktree,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch (e) {
      // git grep exits 1 when nothing matches; any other failure is reported, not treated as unwired.
      if (e.status !== 1) return { files, skipped: 'Wiring check could not run git grep in worktree.' };
      out = '';
    }
    const callers = out.split('\n').map((s) => s.trim())
      .filter((h) => h && h !== f && !isTestFile(h));
    if (!callers.length) files.push(f);
  }
  return { files, skipped: null };
}

function reviewBuiltStatus({ taskText = '', diff = '', worktree } = {}) {
  const text = String(taskText || '');
  const points = extractTaskPoints(text).wanted;
  const { added, newFiles } = parseDiff(diff);

  const missingPoints = [];
  const partly = [];
  for (const p of points) {
    const r = classifyPoint(p, added);
    if (r.level === 'not built') {
      missingPoints.push({ index: p.index, text: p.text, evidence: '' });
    } else if (r.level === 'partly') {
      partly.push({ index: p.index, text: p.text, evidence: r.evidence });
    }
  }

  const wiring = findUnwired(newFiles, text, worktree);
  for (const f of wiring.files) {
    missingPoints.push({ index: null, text: `new module ${f} is not called outside its tests`, evidence: f });
  }

  const blocked = missingPoints.length > 0;
  const parts = [];
  const notBuilt = missingPoints.filter((m) => m.index != null);
  if (notBuilt.length) parts.push('Not built: ' + notBuilt.map((m) => `${m.index}. ${m.text}`).join('; ') + '.');
  if (wiring.files.length) parts.push('Unwired new module(s): ' + wiring.files.join(', ') + '.');
  if (partly.length) parts.push('Partly built: ' + partly.map((m) => `${m.index}. ${m.text}`).join('; ') + '.');
  if (wiring.skipped) parts.push(wiring.skipped);
  if (!blocked && !points.length) parts.push('No WANTED points found in task text.');
  if (!blocked && points.length) parts.push(`All ${points.length} WANTED point(s) have evidence in the diff.`);

  return {
    status: blocked ? 'blocked' : 'approved',
    missingPoints,
    summary: [blocked ? 'BLOCKED.' : 'APPROVED.', ...parts].join(' ')
  };
}

module.exports = { reviewBuiltStatus };
