'use strict';

// Transcript index sweep (FF-2). Reads one Claude Code session .jsonl, appends only the lines
// after the stored per-session cursor to one SecondBrain note per session, and writes a pending
// summary + decisions record for the pipeline. Triggered only by onTranscriptEnd(path), which the
// SessionEnd/Stop hook calls. No timers, no directory scans, no model/LLM calls.
//
// Kill switch: the sweep does nothing unless AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP === '1'.
// Summary/decisions: no local pipeline entry point was found, so they are written as pending JSON
// under <pipelineDir>/transcript-index-pending/<sessionId>.json.

const fs = require('fs');
const path = require('path');
const { appendMarkdownLineAtomic } = require('./apply-group-a-brain-dump.js');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const CURSOR_FILE_NAME = 'transcript-index-cursors.json';
const DECISION_RE = /\b(decid\w*|decision|we will|go with|agreed|never|always)\b/i;
const FEATURE_PATH_RE = /feature-forge\/features\/([A-Za-z0-9._-]+)\//;
const QUOTE_MAX = 240;
const TOPIC_MAX = 60;

// Returns [{ line (1-based), raw, entry }] for every line, including blank ones.
function readTranscript(file) {
  const text = fs.readFileSync(file, 'utf8');
  const parts = text.split(/\r?\n/);
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts.map((raw, i) => {
    let entry = null;
    if (raw.trim()) {
      try { entry = JSON.parse(raw); } catch { entry = null; }
    }
    return { line: i + 1, raw, entry };
  });
}

function readJsonOr(file, fallback) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : fallback;
  } catch {
    return fallback;
  }
}

function loadCursors(cursorFile) {
  return readJsonOr(cursorFile, {});
}

// writeJsonAtomicSync: temp file in the same dir, fsync, then rename over the target.
function saveCursors(cursorFile, cursors) {
  writeJsonAtomicSync(cursorFile, cursors);
}

function pad(n) {
  return String(n).padStart(2, '0');
}

// 'Claude Code Session YYYY-MM-DD HHmm <topic>' with ':', '/', '\\' and control chars removed.
function noteName(now, topic) {
  const d = new Date(now);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hhmm = `${pad(d.getHours())}${pad(d.getMinutes())}`;
  const clean = String(topic ?? '')
    .replace(/[:\/\\\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TOPIC_MAX)
    .trim();
  return `Claude Code Session ${date} ${hhmm}${clean ? ` ${clean}` : ''}`;
}

function roleOf(entry) {
  return entry?.message?.role || entry?.type;
}

function textOf(entry) {
  const c = entry?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((p) => p && p.type === 'text').map((p) => p.text || '').join(' ');
  return '';
}

function toolPaths(entry) {
  const c = entry?.message?.content;
  if (!Array.isArray(c)) return [];
  return c
    .filter((p) => p && p.type === 'tool_use' && p.input)
    .map((p) => p.input.file_path || p.input.path || '')
    .filter(Boolean);
}

function extract(lines) {
  const out = { decisions: [], slugs: [], queueWrites: [], designDocs: [], repoEdits: [] };
  const add = (arr, v) => { if (!arr.includes(v)) arr.push(v); };
  for (const { line, entry } of lines) {
    if (!entry) continue;
    if (roleOf(entry) === 'user') {
      const t = textOf(entry).replace(/\s+/g, ' ').trim();
      if (t && DECISION_RE.test(t)) out.decisions.push({ line, quote: t.slice(0, QUOTE_MAX) });
    }
    for (const p of toolPaths(entry)) {
      const m = FEATURE_PATH_RE.exec(p);
      if (m) add(out.slugs, m[1]);
      else if (/(^|\/)queue\//.test(p)) add(out.queueWrites, p);
      else if (/(^|\/)docs\/design\//.test(p)) add(out.designDocs, p);
      else add(out.repoEdits, p);
    }
  }
  return out;
}

function renderChunk(from, to, ex) {
  const out = [`\n## Transcript lines ${from}-${to}`];
  for (const d of ex.decisions) out.push(`- Decision (line ${d.line}): "${d.quote}"`);
  if (ex.slugs.length) out.push(`- Feature slugs: ${ex.slugs.join(', ')}`);
  if (ex.queueWrites.length) out.push(`- Queue writes: ${ex.queueWrites.join(', ')}`);
  if (ex.designDocs.length) out.push(`- Design docs: ${ex.designDocs.join(', ')}`);
  if (ex.repoEdits.length) out.push(`- Repo edits: ${ex.repoEdits.join(', ')}`);
  return out.join('\n') + '\n';
}

function mergeUnique(a, b) {
  return [...new Set([...(a || []), ...(b || [])])];
}

// Opts: transcriptPath, cursorFile, secondBrainDir, pipelineDir, repoRoot, dryRun, now.
function sweep(opts = {}) {
  const { transcriptPath, secondBrainDir, dryRun = false } = opts;
  if (process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP !== '1') return { status: 'disabled' };
  if (!secondBrainDir || !fs.existsSync(secondBrainDir)) {
    return { status: 'skipped', reason: 'secondBrainDir-missing' };
  }
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { status: 'skipped', reason: 'transcript-missing' };
  }

  const repoRoot = opts.repoRoot || path.resolve(__dirname, '..');
  const pipelineDir = opts.pipelineDir || path.join(repoRoot, 'queue');
  const cursorFile = opts.cursorFile || path.join(pipelineDir, CURSOR_FILE_NAME);
  const key = path.basename(transcriptPath, '.jsonl');
  const cursors = loadCursors(cursorFile);
  const prev = cursors[key] && typeof cursors[key] === 'object' ? cursors[key] : {};
  const lastLine = Number.isInteger(prev.lastLine) ? prev.lastLine : 0;

  const all = readTranscript(transcriptPath);
  const fresh = all.filter((l) => l.line > lastLine);
  const ex = extract(fresh);
  const topic = extract(all).slugs[0] || 'session';
  const note = prev.note || noteName(opts.now ?? Date.now(), topic);
  const notePath = path.join(secondBrainDir, `${note}.md`);
  const fromLine = lastLine + 1;
  const toLine = all.length;

  if (dryRun) {
    return { status: 'dry-run', note, notePath, fromLine, toLine, decisions: ex.decisions.length };
  }
  if (fresh.length === 0) return { status: 'no-new-lines', note, notePath, toLine };

  fs.mkdirSync(secondBrainDir, { recursive: true });
  appendMarkdownLineAtomic(notePath, renderChunk(fromLine, toLine, ex));

  const pendingFile = path.join(pipelineDir, 'transcript-index-pending', `${key}.json`);
  const prevPending = readJsonOr(pendingFile, {});
  const prevSummary = prevPending.summary || {};
  writeJsonAtomicSync(pendingFile, {
    sessionId: key,
    note,
    status: 'pending',
    lastLine: toLine,
    summary: {
      features: mergeUnique(prevSummary.features, ex.slugs),
      queueWrites: mergeUnique(prevSummary.queueWrites, ex.queueWrites),
      designDocs: mergeUnique(prevSummary.designDocs, ex.designDocs),
      repoEdits: mergeUnique(prevSummary.repoEdits, ex.repoEdits),
    },
    decisions: [...(Array.isArray(prevPending.decisions) ? prevPending.decisions : []), ...ex.decisions],
  });

  cursors[key] = { lastLine: toLine, note, updatedAt: new Date(opts.now ?? Date.now()).toISOString() };
  saveCursors(cursorFile, cursors);
  return { status: 'swept', note, notePath, fromLine, toLine, decisions: ex.decisions.length };
}

// Trigger: called by scripts/transcript-session-end.js after the marker is written.
// Never throws; any failure is reported as a status object.
function onTranscriptEnd(transcriptPath, opts = {}) {
  try {
    return sweep({
      transcriptPath,
      repoRoot: opts.repoRoot,
      pipelineDir: opts.pipelineDir,
      cursorFile: opts.cursorFile,
      secondBrainDir: opts.secondBrainDir || process.env.AGENT_MANAGER_SECOND_BRAIN_DIR,
      now: opts.now,
    });
  } catch (err) {
    return { status: 'error', reason: err.message };
  }
}

module.exports = { readTranscript, loadCursors, saveCursors, noteName, sweep, onTranscriptEnd };
