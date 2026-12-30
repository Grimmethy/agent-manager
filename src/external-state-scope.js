'use strict';

// external-state-scope.js -- what a task ASKS FOR, separated from how it describes the problem (hub HUB0959, piece 01).
//
// The external-state gate (src/local-agentic-write-draft.js detectExternalDependency) used to scan the whole title + rawText, so a task
// whose SAW/COST prose only described a git remote ('the push to origin failed') was blocked as if it had to run one. This module gives
// the gate (piece 02) and the staleness check (piece 04) two pure helpers:
//
//   externalStateScope(task) -> string   the ACCEPTANCE:/WANTED: sections of promptContext.rawText, plus a structured acceptance or
//                                        target-files field when the task has one; the full title + rawText when none is found.
//   isGitRemoteAction(text)  -> boolean  true only for imperative git remote actions (git push/fetch/pull, git clone <url>,
//                                        git remote add|set-url, push to origin, create the remote); false for bare mentions of a remote.
//
// Pure: no I/O, no clock, no environment. The gate's block reason string is not defined here and does not change.

// A section header at the start of a line: 'WANTED:', 'ACCEPTANCE:', 'SAW (2026-12-08):' and so on. The captured word decides whether the
// section is part of the ask. Headers are upper-case words, so ordinary prose that happens to contain 'wanted:' does not start a section.
const SECTION_HEADER_RE = /^[ \t]*([A-Z][A-Z -]{1,30}?)(?:\s*\([^)\n]*\))?:/gm;
const ASK_SECTIONS = new Set(['WANTED', 'ACCEPTANCE', 'ACCEPTANCE CRITERIA']);

// Structured fields a task record may carry instead of (or as well as) the sections in its text.
const STRUCTURED_FIELDS = ['acceptance', 'acceptanceCriteria', 'targetFiles'];

function textOf(value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n');
  if (typeof value === 'object') return '';
  return String(value);
}

// The text of every ASK section in rawText, in order. A section runs from its header to the next header (of any kind) or the end.
function askSections(rawText) {
  const text = textOf(rawText);
  const headers = [...text.matchAll(SECTION_HEADER_RE)];
  const parts = [];
  headers.forEach((m, i) => {
    const name = m[1].trim().replace(/\s+/g, ' ');
    if (!ASK_SECTIONS.has(name)) return;
    const end = i + 1 < headers.length ? headers[i + 1].index : text.length;
    const body = text.slice(m.index + m[0].length, end).trim();
    if (body) parts.push(body);
  });
  return parts;
}

function structuredParts(task, ctx) {
  const parts = [];
  for (const key of STRUCTURED_FIELDS) {
    const v = textOf(ctx[key] !== undefined ? ctx[key] : task[key]).trim();
    if (v) parts.push(v);
  }
  return parts;
}

function externalStateScope(task) {
  const t = task && typeof task === 'object' ? task : {};
  const ctx = t.promptContext && typeof t.promptContext === 'object' ? t.promptContext : {};
  const parts = askSections(ctx.rawText).concat(structuredParts(t, ctx));
  if (parts.length) return parts.join('\n');
  return [textOf(t.title), textOf(ctx.rawText)].filter(Boolean).join(' ');
}

// Imperative forms only. Each pattern names the action itself; a sentence that merely mentions 'the origin remote' or 'a remote branch'
// matches none of them.
const GIT_REMOTE_ACTION_RES = [
  /\bgit\s+(?:push|fetch|pull)\b/i,
  /\bgit\s+clone\s+\S+/i,
  /\bgit\s+remote\s+(?:add|set-url)\b/i,
  /\bpush\s+(?:it\s+|them\s+|the\s+\S+\s+)?to\s+origin\b/i,
  /\bcreate\s+(?:the|a)\s+remote\b/i,
];

function isGitRemoteAction(text) {
  const s = textOf(text);
  if (!s) return false;
  return GIT_REMOTE_ACTION_RES.some((re) => re.test(s));
}

module.exports = { externalStateScope, isGitRemoteAction, askSections };
