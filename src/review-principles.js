'use strict';

// FF-3: Review applies each cited principle's review check to the diff.
// For each principle in task.plan.principles, runs the principle's "Review check"
// against the diff. A failed check produces a needs-work verdict naming the P-number
// and quoting the check, so the next draft knows what to fix.
//
// While the principles file is DRAFT, findings are recorded as notes (FF-1) and do
// not change the verdict.
//
// Failure response: principles unreadable -> review runs as today and the verdict
// says 'principles not checked (unreadable)'.

const fs = require('fs');
const os = require('os');
const { isTestFile } = require('./plan-principles.js');
const path = require('path');
const { loadPrinciples } = require('./principles.js');
const { findErrorPaths } = require('./principle-error-path.js');

const SKILL_REL = path.join('skills', 'principles', 'SKILL.md');

// Principle IDs that have a deterministic review check (the rest are advisory-only).
const DETERMINISTIC_PRINCIPLES = new Set([
  'P-1', // No poll/timer (setInterval, poll loop)
  'P-2', // No new non-Rust modules
  'P-4', // Handle every new error path
  'P-5', // No new state file/ledger
  'P-9', // No new limit/timeout constant
  'P-12', // No direct model-server call
]);

function candidatePaths(repoRoot, env, homeDir) {
  if (env.AGENT_MANAGER_PRINCIPLES_PATH) return [env.AGENT_MANAGER_PRINCIPLES_PATH];
  const out = [];
  for (const root of [repoRoot, path.join(__dirname, '..')]) {
    if (!root) continue;
    out.push(path.join(root, '.claude', SKILL_REL), path.join(root, 'docs', 'agents', SKILL_REL));
  }
  out.push(path.join(homeDir, '.claude', SKILL_REL));
  return out;
}

// Parse the principles file and return { principles: [{id, title, reviewCheck}], draftNote }.
function parsePrinciplesFile(text) {
  const body = String(text || '').replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');
  const entries = [];
  let current = null;
  const ENTRY_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(P-\d+)\b(?:\*\*)?\s*[.:)\u2013\u2014-]*\s*(.*)$/;
  for (const line of body.split('\n')) {
    const m = line.match(ENTRY_RE);
    if (m) {
      current = { id: m[1], title: m[2].replace(/\*\*/g, '').trim(), lines: [] };
      entries.push(current);
    } else if (/^#{1,2}\s/.test(line)) {
      current = null;
    } else if (current) {
      current.lines.push(line);
    }
  }
  const principles = [];
  for (const e of entries) {
    const parsed = loadPrinciples(e.lines.join('\n').replace(/\*\*/g, ''));
    const reviewCheck = parsed['Review check'];
    if (reviewCheck && !principles.some((p) => p.id === e.id)) {
      principles.push({ id: e.id, title: e.title, reviewCheck });
    }
  }
  const draftNote = body.split(/\n\s*\n/)
    .map((p) => p.split('\n').filter((l) => !/^  *#/.test(l)).join(' ').trim())
    .filter((p) => /\bDRAFT\b/.test(p))
    .join(' ')
    .slice(0, 400);
  return { principles, draftNote };
}

// Read the principles file. Returns { principles, draftNote, path, isDraft } or { principles: [], problem }.
function readPrinciples({ repoRoot, env = process.env, homeDir = os.homedir() } = {}) {
  if (env.AGENT_MANAGER_PRINCIPLES === 'false') return null;
  const tried = candidatePaths(repoRoot, env, homeDir);
  const file = tried.find((p) => fs.existsSync(p));
  if (!file) return { principles: [], problem: `no principles skill file (looked in ${tried.join(', ')})` };
  try {
    const text = fs.readFileSync(file, 'utf8');
    const parsed = parsePrinciplesFile(text);
    if (!parsed.principles.length) return { principles: [], problem: `${file} has no 'P-n' entry with a 'Review check:' line` };
    return { ...parsed, path: file, isDraft: !!parsed.draftNote };
  } catch (err) {
    return { principles: [], problem: `${file} could not be read: ${err.message}` };
  }
}

// Check if a diff contains a setInterval call.
function hasSetInterval(diff) {
  return /\bsetInterval\s*\(/.test(diff);
}

// Check if a diff contains a poll loop pattern.
function hasPollLoop(diff) {
  return /(?:while|for)\s*\([^)]*\)\s*\{[^}]*\b(?:sleep|wait|delay|setTimeout|poll)\b/i.test(diff) ||
         /\bpoll\s*\(/.test(diff) ||
         /setInterval\s*\(/.test(diff);
}

const SOURCE_EXT = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|bash)$/i;
const DATA_EXT = /\.(?:json|jsonl|ndjson|db|sqlite3?|csv)$/i;

// P-2: the files a diff CREATES (git's 'new file mode', tests left out), as given in changedFiles, that are higher-level source modules (not Rust, not data, docs or config).
function hasNewNonRustModule(diff, changedFiles) {
  return (changedFiles || []).some((f) => SOURCE_EXT.test(f) && !isTestFile(f));
}

// P-4: a new error path is a catch whose body does nothing with the error beyond logging or ignoring it. A catch that returns a value, rethrows, assigns a field,
// calls a handler or appends history is a response and passes (owner 2026-12-12: a log line alone is not a response, but an ordinary try/catch is not an error path without one).
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

// Remove calls to console.* / logger.* / log(...) with balanced parentheses.
function stripLogCalls(text) {
  const re = /\b(?:console|logger|log)\s*(?:\.\s*\w+)?\s*\(/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index < last) continue;
    let depth = 1;
    let i = re.lastIndex;
    while (i < text.length && depth > 0) {
      const c = text[i];
      if (c === '(') depth++;
      else if (c === ')') depth--;
      i++;
    }
    out += text.slice(last, m.index);
    last = i;
    re.lastIndex = i;
  }
  return out + text.slice(last);
}

// True when the body (text between the braces) has nothing left once comments, log calls and bare no-ops (return; continue; break; a lone identifier) are removed.
function bodyDoesNothing(body) {
  let rest = stripLogCalls(stripComments(body));
  rest = rest.replace(/\b(?:return|continue|break)\s*;/g, ' ').replace(/\bvoid\s+\w+\s*;?/g, ' ').replace(/(^|[;\s])\w+\s*;/g, '$1');
  return !/[^\s;]/.test(rest);
}

// The text between the brace that opens at openIdx and its match, skipping strings; unbalanced (a hunk cut short) returns what is left.
function braceBody(text, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote || (c === '\n' && quote !== '`')) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return text.slice(openIdx + 1, i); }
  }
  return text.slice(openIdx + 1);
}

// The hunks of the non-test files in a unified diff, each as new-side lines ({text, added}); removed lines do not exist on the new side.
function newSideHunks(rawDiff) {
  const hunks = [];
  let skip = false;
  let cur = null;
  for (const line of String(rawDiff || '').split('\n')) {
    const h = line.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (h) { skip = isTestFile(h[2]); cur = null; continue; }
    if (skip) continue;
    if (/^@@/.test(line)) { cur = []; hunks.push(cur); continue; }
    if (!cur || /^\+\+\+ |^--- /.test(line)) continue;
    // a whole-line comment is not code: a comment that mentions a catch is not an error path
    const code = (t) => (/^\s*(?:\/\/|\*|\/\*)/.test(t) ? '' : t);
    if (line.startsWith('+')) cur.push({ text: code(line.slice(1)), added: true });
    else if (line.startsWith(' ')) cur.push({ text: code(line.slice(1)), added: false });
  }
  return hunks;
}

// Each element is true for a new catch the added lines introduce whose body only logs or ignores the error.
function unansweredCatches(rawDiff) {
  const found = [];
  for (const hunk of newSideHunks(rawDiff)) {
    const text = hunk.map((l) => l.text).join('\n');
    const lineStart = [];
    let off = 0;
    for (const l of hunk) { lineStart.push(off); off += l.text.length + 1; }
    const lineOf = (idx) => {
      let lo = 0; let hi = lineStart.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStart[mid] <= idx) lo = mid; else hi = mid - 1; }
      return lo;
    };
    const re = /\bcatch\b\s*(?:\([^)]*\))?\s*\{/g;
    let m;
    while ((m = re.exec(text))) {
      if (!hunk[lineOf(m.index)].added) continue;
      if (bodyDoesNothing(braceBody(text, m.index + m[0].length - 1))) found.push(true);
    }
    // promise form: a rejection handler that is empty, returns null or undefined, or is the console function
    const pre = /\.catch\s*\(\s*(?:(?:async\s*)?\(\s*\w*\s*\)\s*=>\s*(?:\{[^}]*\}|null|undefined|void 0|\w+\s*\([^)]*\))|console\s*\.\s*\w+)\s*\)/g;
    while ((m = pre.exec(text))) {
      if (!hunk[lineOf(m.index)].added) continue;
      const inner = m[0].replace(/^\.catch\s*\(/, '').replace(/\)$/, '').trim();
      const arrow = inner.match(/=>\s*([\s\S]*)$/);
      const handler = arrow ? arrow[1].trim() : '';
      const ignored = !arrow
        ? /^console\b/.test(inner) // the handler is the console function itself: the error goes to the log only
        : /^(?:null|undefined|void 0)$/.test(handler) || bodyDoesNothing(/^\{/.test(handler) ? handler.slice(1, -1) : handler + ';');
      if (ignored) found.push(true);
    }
  }
  return found;
}

// Check if a diff introduces a new error path with no response (see above). Takes the raw diff or the added text of one.
function hasNewErrorPath(diff) {
  const d = String(diff || '');
  if (/^diff --git /m.test(d)) return unansweredCatches(d).length > 0;
  // plain text with no file headers: treat every line as added, one hunk
  return unansweredCatches('diff --git a/x.js b/x.js\n@@ -0,0 +1 @@\n' + d.split('\n').map((l) => '+' + l).join('\n')).length > 0;
}

// P-5: a state file or ledger the diff CREATES (changedFiles = the new files): a data file named for state, a ledger, a queue, a store, a cache or a history.
// Editing package.json or package-lock.json, adding a *.lock, or creating source code does not count.
function hasNewStateFile(diff, changedFiles) {
  return (changedFiles || []).some((f) => {
    if (isTestFile(f) || /(^|\/)test-fixtures?\//.test(f)) return false;
    const base = path.basename(f);
    if (/lock/i.test(base) && !/ledger/i.test(base)) return false;
    return DATA_EXT.test(base) && /(?:^|[-_.])(?:state|ledger|queue|store|cache|history|registry)(?:[-_.]|$)/i.test(base.replace(DATA_EXT, ''));
  });
}

// A quoted string with no digit names a kind, not a number, so it is not a limit.
// Check if a diff introduces a new limit or timeout constant.
function hasNewLimitTimeout(diff) {
  return /\b(?:MAX_|MIN_|TIMEOUT_|LIMIT_|THRESHOLD_|CAP_)\w+[ \t]*=(?![ \t]*(?:'[^'\n\d]*'|"[^"\n\d]*"|`[^`\n\d]*`)[ \t]*;?[ \t]*(?:\r?\n|$))/i.test(diff) ||
         /\b(?:setTimeout|setInterval|sleep|delay)\s*\([^)]*\d+\s*(?:ms|毫秒)/i.test(diff);
}

// Check if a diff introduces a direct model-server call.
function hasDirectModelCall(diff) {
  return /\bfetch\s*\(\s*['"]https?:\/\/.*(?:openai|anthropic|ollama|local-model)/i.test(diff) ||
         /\baxios\s*\.\s*post\s*\(\s*['"]https?:\/\/.*(?:openai|anthropic|ollama)/i.test(diff) ||
         /\bhttp\s*\.\s*(?:get|post|put|delete)\s*\(\s*['"]https?:\/\/.*(?:openai|anthropic|ollama)/i.test(diff);
}

// P-4 (step 1 of 2): the error paths a diff adds, outside tests and whole-line comments, each need a response and a route (findErrorPaths decides).
// Returns one problem per failing record; an empty list passes.
function nonTestDiff(rawDiff) {
  const out = [];
  let skip = false;
  for (const line of String(rawDiff || '').split('\n')) {
    const h = line.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (h) skip = isTestFile(h[2]);
    if (skip) continue;
    out.push(/^\+\s*(?:\/\/|\*|\/\*)/.test(line) ? '+' : line);
  }
  return out.join('\n');
}

function errorPathProblems(rawDiff) {
  const raw = String(rawDiff || '');
  const text = /^diff --git /m.test(raw) ? nonTestDiff(raw) : 'diff --git a/x.js b/x.js\n@@ -0,0 +1 @@\n' + raw.split('\n').map((l) => '+' + l).join('\n');
  const problems = [];
  for (const r of findErrorPaths(text)) {
    if (r.skipped) {
      problems.push(`${r.reason} (${r.text.trim()}), so its error paths cannot be checked`);
      continue;
    }
    const where = `${r.file}:${r.line}`;
    if (!r.hasResponse && !r.hasRoute) problems.push(`no response and no route at ${where}`);
    else if (!r.hasResponse) problems.push(`no response at ${where}`);
    else if (!r.hasRoute) problems.push(`no route at ${where}`);
  }
  return problems;
}

// Run the review check for a specific principle against the diff.
function runPrincipleCheck(principle, rawDiff, changedFiles) {
  // A real diff is scanned for what it adds outside tests (context, removed lines and test fixtures never trigger a principle); plain text is scanned as given.
  const diff = /^diff --git /m.test(String(rawDiff || '')) ? addedNonTestText(rawDiff) : rawDiff;
  switch (principle.id) {
    case 'P-1':
      if (hasPollLoop(diff)) {
        return { passed: false, reason: `P-1 ${principle.reviewCheck}: diff contains poll/timer pattern` };
      }
      return { passed: true };
    case 'P-2':
      if (hasNewNonRustModule(diff, changedFiles)) {
        return { passed: false, reason: `P-2 ${principle.reviewCheck}: diff introduces new non-Rust module` };
      }
      return { passed: true };
    case 'P-4': {
      const problems = errorPathProblems(rawDiff);
      if (problems.length) {
        return { passed: false, reason: `P-4 ${principle.reviewCheck}: ${problems.join('; ')}` };
      }
      return { passed: true };
    }
    case 'P-5':
      if (hasNewStateFile(diff, changedFiles)) {
        return { passed: false, reason: `P-5 ${principle.reviewCheck}: diff introduces new state file/ledger` };
      }
      return { passed: true };
    case 'P-9':
      if (hasNewLimitTimeout(diff)) {
        return { passed: false, reason: `P-9 ${principle.reviewCheck}: diff introduces new limit/timeout constant` };
      }
      return { passed: true };
    case 'P-12':
      if (hasDirectModelCall(diff)) {
        return { passed: false, reason: `P-12 ${principle.reviewCheck}: diff contains direct model-server call` };
      }
      return { passed: true };
    default:
      return { passed: true, advisory: true };
  }
}

// Extract changed files from a unified diff.
function extractChangedFiles(rawDiff) {
  if (!rawDiff) return [];
  const files = [];
  const lines = rawDiff.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (m) {
      const file = m[2];
      if (!/^\/dev\/null/.test(file)) files.push(file);
    }
  }
  return [...new Set(files)];
}

// Main entry point: run principle review checks.
// Returns { findings: [{principle, passed, reason, cited}], checked: [P-n], isDraft, problem } or null if principles are disabled.
// env and homeDir default to the process's own; a test passes its own so it does not depend on this machine's home folder.
function runPrincipleReview({ task, repoRoot, rawDiff, env = process.env, homeDir = os.homedir() }) {
  const loaded = readPrinciples({ repoRoot, env, homeDir });
  if (!loaded) return null; // Principles disabled
  if (loaded.problem) return { findings: [], isDraft: false, problem: loaded.problem };

  const citedPrinciples = (task.plan && task.plan.principles) || [];
  const touched = touchedPrincipleIds(rawDiff, loaded.principles);
  if (!citedPrinciples.length && !touched.length) return { findings: [], checked: [], isDraft: loaded.isDraft, problem: null };

  const findings = [];
  const seen = new Set();

  for (const cited of citedPrinciples) {
    if (seen.has(cited.id)) continue;
    const principle = loaded.principles.find((p) => p.id === cited.id);
    if (!principle) continue; // Principle not in file, skip
    seen.add(cited.id);
    // A cited principle with a plan answer passes: the answer is the response (P-4 names the responder, P-2 the reason, P-1 why no event exists) and is recorded.
    const answer = String(cited.answer || '').trim();
    const check = runPrincipleCheck(principle, rawDiff, newNonTestFiles(rawDiff));
    if (!check.passed && answer) {
      findings.push({ passed: true, principle: cited.id, cited: true, response: answer });
    } else {
      findings.push({ ...check, principle: cited.id, cited: true });
    }
  }

  // A principle the diff plainly touches is checked even when the plan did not cite it; a failure then says so.
  for (const id of touched) {
    if (seen.has(id)) continue;
    seen.add(id);
    const principle = loaded.principles.find((p) => p.id === id);
    const check = runPrincipleCheck(principle, rawDiff, newNonTestFiles(rawDiff));
    findings.push({ passed: false, principle: id, cited: false, reason: `${check.reason} (the plan did not cite ${id})` });
  }

  return { findings, checked: findings.map((f) => f.principle), isDraft: loaded.isDraft, problem: null };
}

// The '+' lines of the non-test files in a unified diff: what the change newly adds. Context, removed lines and test fixtures do not count as touching a principle.
function addedNonTestText(rawDiff) {
  const out = [];
  let skip = false;
  for (const line of String(rawDiff || '').split('\n')) {
    const h = line.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (h) { skip = isTestFile(h[2]); continue; }
    if (!skip && /^\+(?!\+\+)/.test(line)) out.push(line.slice(1));
  }
  return out.join('\n');
}

// Files the diff creates (a state-file or module principle is touched by a new file, not by editing package-lock.json), tests left out.
function newNonTestFiles(rawDiff) {
  const out = [];
  let file = null;
  for (const line of String(rawDiff || '').split('\n')) {
    const h = line.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (h) file = h[2];
    else if (file && /^new file mode/.test(line) && !isTestFile(file)) out.push(file);
  }
  return out;
}

// The deterministic principles (in file order of DETERMINISTIC_PRINCIPLES) whose detector fires on what the diff adds outside tests.
function touchedPrincipleIds(rawDiff, principles) {
  const files = newNonTestFiles(rawDiff);
  const ids = [];
  for (const id of DETERMINISTIC_PRINCIPLES) {
    const principle = principles.find((p) => p.id === id);
    if (principle && !runPrincipleCheck(principle, rawDiff, files).passed) ids.push(id);
  }
  return ids;
}

module.exports = {
  runPrincipleReview,
  readPrinciples,
  parsePrinciplesFile,
  runPrincipleCheck,
  extractChangedFiles,
  DETERMINISTIC_PRINCIPLES,
  unansweredCatchCount: (diff) => unansweredCatches(diff).length,
};
