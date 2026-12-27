'use strict';

// Discussed-in rebuild (wiki links both ways). Given a session note, rebuilds the
// 'Discussed in' section of every linked entry, repo, or design-doc note from the full set of
// session notes that link to it. Only the text between the discussed-in markers is written.
// No timers: the trigger is the caller (onTranscriptEnd wiring is a later step).
//
// Gate: AGENT_MANAGER_DISCUSSED_IN_SWEEP === '1'. Root: getSecondBrainDir(); null -> one log line, no writes.

const fs = require('fs');
const path = require('path');
const { getSecondBrainDir } = require('./config.js');
const { writeAtomicSync } = require('./atomic-write.js');
const { MACHINE_SUBDIR } = require('./transcript-index-sweep.js');
const { CHAT_CONTEXT_LOG_SUBDIR } = require('./transcript-index-facts.js');

// FF-5: every machine dir whose notes are source notes (Claude Code sessions and chat-plugin chats).
const SOURCE_SUBDIRS = [MACHINE_SUBDIR, CHAT_CONTEXT_LOG_SUBDIR];

const START = '<!-- discussed-in:start -->';
const END = '<!-- discussed-in:end -->';
const LINK_RE = /\[\[([^\]|#]+?)(?:[|#][^\]]*)?\]\]/g;

function gateOn() {
  return process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP === '1';
}

// Every .md under root as a root-relative path. The machine dir is skipped entirely.
function walkMd(root, rel = '', out = []) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) {
      if (SOURCE_SUBDIRS.includes(r)) continue;
      walkMd(root, r, out);
    } else if (e.isFile() && e.name.endsWith('.md')) {
      out.push(r);
    }
  }
  return out;
}

// Session notes live in the machine dir.
function sessionNotePaths(root) {
  const out = [];
  for (const sub of SOURCE_SUBDIRS) {
    const dir = path.join(root, sub);
    try {
      out.push(...fs.readdirSync(dir).filter((n) => n.endsWith('.md')).map((n) => path.join(dir, n)));
    } catch { /* dir not created yet */ }
  }
  return out;
}

function linkNames(text) {
  const names = new Set();
  for (const m of text.matchAll(LINK_RE)) names.add(m[1].trim());
  return names;
}

// Replaces only the text between the markers. Appends a marker block when none exist.
function rebuildSection(text, labels) {
  const bullets = labels.map((l) => `- [[${l}]]`).join('\n');
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if ((s === -1) !== (e === -1) || (s !== -1 && e < s)) {
    throw new Error('discussed-in: unbalanced or misordered markers');
  }
  if (s !== -1) {
    return text.slice(0, s) + START + '\n' + bullets + '\n' + text.slice(e);
  }
  let sep = '\n\n';
  if (text === '' || text.endsWith('\n\n')) sep = '';
  else if (text.endsWith('\n')) sep = '\n';
  return text + sep + '## Discussed in\n' + START + '\n' + bullets + '\n' + END + '\n';
}

// sessionNote: a session note path (absolute, or relative to the SecondBrain root). The second
// parameter is reserved for future options and is unused today.
function rebuildDiscussedIn(sessionNote, opts = {}) {
  void opts;
  if (!gateOn()) return { status: 'gated-off', updated: [] };
  const root = getSecondBrainDir();
  if (!root) {
    console.log('discussed-in: SECOND_BRAIN_DIR not set; skipping rebuild');
    return { status: 'no-root', updated: [] };
  }

  const sessions = new Set(sessionNotePaths(root));
  if (sessionNote) sessions.add(path.resolve(root, sessionNote));

  const labelsByTarget = new Map();
  for (const sp of sessions) {
    let text;
    try {
      text = fs.readFileSync(sp, 'utf8');
    } catch {
      continue;
    }
    const label = path.basename(sp, '.md');
    for (const name of linkNames(text)) {
      if (!labelsByTarget.has(name)) labelsByTarget.set(name, new Set());
      labelsByTarget.get(name).add(label);
    }
  }

  const index = new Map();
  for (const rel of walkMd(root).sort()) {
    const name = path.basename(rel, '.md');
    if (!index.has(name)) index.set(name, rel);
  }

  const updated = [];
  for (const name of [...labelsByTarget.keys()].sort()) {
    const rel = index.get(name);
    if (!rel) continue;
    try {
      const abs = path.join(root, rel);
      const before = fs.readFileSync(abs, 'utf8');
      const after = rebuildSection(before, [...labelsByTarget.get(name)].sort());
      if (after !== before) {
        writeAtomicSync(abs, after);
        updated.push(rel);
      }
    } catch (err) {
      // One malformed or unwritable target must not abort the run; leave its file untouched.
      console.log(`discussed-in: skipped ${rel}: ${err.message}`);
      continue;
    }
  }
  return { status: 'rebuilt', updated };
}

module.exports = { rebuildDiscussedIn, rebuildSection, walkMd, START, END, MACHINE_SUBDIR, SOURCE_SUBDIRS };
