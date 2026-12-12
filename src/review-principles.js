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
const path = require('path');
const { loadPrinciples } = require('./principles.js');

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

// Check if a diff introduces a new non-Rust module (new .js/.py/.ts file that isn't Rust).
function hasNewNonRustModule(diff, changedFiles) {
  const newFiles = changedFiles.filter((f) => /^\+/.test(f) && !f.endsWith('.rs') && !f.endsWith('.toml'));
  return newFiles.length > 0;
}

// Check if a diff introduces a new error path (new try/catch, new error handling).
function hasNewErrorPath(diff) {
  return /\btry\s*\{/.test(diff) || /\bcatch\s*\(/.test(diff) || /throw\s+new\s+\w+Error/.test(diff);
}

// Check if a diff introduces a new state file or ledger.
function hasNewStateFile(diff, changedFiles) {
  const statePatterns = [/state/i, /ledger/i, /store/i, /cache/i, /db/i, /sqlite/i, /json$/];
  return changedFiles.some((f) => statePatterns.some((p) => p.test(f)));
}

// Check if a diff introduces a new limit or timeout constant.
function hasNewLimitTimeout(diff) {
  return /\b(?:MAX_|MIN_|TIMEOUT_|LIMIT_|THRESHOLD_|CAP_)\w+\s*=/i.test(diff) ||
         /\b(?:setTimeout|setInterval|sleep|delay)\s*\([^)]*\d+\s*(?:ms|毫秒)/i.test(diff);
}

// Check if a diff introduces a direct model-server call.
function hasDirectModelCall(diff) {
  return /\bfetch\s*\(\s*['"]https?:\/\/.*(?:openai|anthropic|ollama|local-model)/i.test(diff) ||
         /\baxios\s*\.\s*post\s*\(\s*['"]https?:\/\/.*(?:openai|anthropic|ollama)/i.test(diff) ||
         /\bhttp\s*\.\s*(?:get|post|put|delete)\s*\(\s*['"]https?:\/\/.*(?:openai|anthropic|ollama)/i.test(diff);
}

// Run the review check for a specific principle against the diff.
function runPrincipleCheck(principle, diff, changedFiles) {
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
    case 'P-4':
      if (hasNewErrorPath(diff)) {
        return { passed: false, reason: `P-4 ${principle.reviewCheck}: diff introduces new error path` };
      }
      return { passed: true };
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
// Returns { findings: [{principle, passed, reason}], isDraft, problem } or null if principles are disabled.
// env and homeDir default to the process's own; a test passes its own so it does not depend on this machine's home folder.
function runPrincipleReview({ task, repoRoot, rawDiff, env = process.env, homeDir = os.homedir() }) {
  const loaded = readPrinciples({ repoRoot, env, homeDir });
  if (!loaded) return null; // Principles disabled
  if (loaded.problem) return { findings: [], isDraft: false, problem: loaded.problem };

  const citedPrinciples = (task.plan && task.plan.principles) || [];
  if (!citedPrinciples.length) return { findings: [], isDraft: loaded.isDraft, problem: null };

  const changedFiles = extractChangedFiles(rawDiff);
  const findings = [];

  for (const cited of citedPrinciples) {
    const principle = loaded.principles.find((p) => p.id === cited.id);
    if (!principle) continue; // Principle not in file, skip

    const check = runPrincipleCheck(principle, rawDiff, changedFiles);
    findings.push(check);
  }

  return { findings, isDraft: loaded.isDraft, problem: null };
}

module.exports = {
  runPrincipleReview,
  readPrinciples,
  parsePrinciplesFile,
  runPrincipleCheck,
  extractChangedFiles,
  DETERMINISTIC_PRINCIPLES,
};
