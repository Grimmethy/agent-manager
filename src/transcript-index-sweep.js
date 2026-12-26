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
const { tagsFor, renderTagsLine, loadPrivateTopics } = require('./private-topics.js');

const CURSOR_FILE_NAME = 'transcript-index-cursors.json';
// Machine-written dir under the SecondBrain root. Not in CANONICAL_TOP_LEVEL, so brain_dump_sort
// never files into it (same exclusion as 'Agent Manager Reports/Chat Context Logs/').
const MACHINE_SUBDIR = path.join('Agent Manager Reports', 'Claude Code Sessions');
// Only these tools write or edit files; reads must not count as files written.
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const API_7466_RE = /:7466\b/;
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
    .filter((p) => p && p.type === 'tool_use' && p.input && EDIT_TOOLS.has(p.name))
    .map((p) => p.input.file_path || p.input.path || '')
    .filter(Boolean);
}

// Feature Forge touches via the :7466 API: a Bash tool call that hits the API and names a slug.
function apiSlugs(entry) {
  const c = entry?.message?.content;
  if (!Array.isArray(c)) return [];
  const out = [];
  for (const p of c) {
    if (!p || p.type !== 'tool_use' || p.name !== 'Bash' || !p.input) continue;
    const cmd = String(p.input.command || '');
    if (!API_7466_RE.test(cmd)) continue;
    const m = /\/features\/([A-Za-z0-9._-]+)/.exec(cmd);
    if (m) out.push(m[1]);
  }
  return out;
}

// Extract queue file names written during the session.
function tasksFiled(lines) {
  const out = [];
  const seen = new Set();
  for (const { line, entry } of lines) {
    if (!entry) continue;
    // Check file paths in tool inputs.
    for (const p of toolPaths(entry)) {
      if (/(^|\/)queue\//.test(p) && !seen.has(p)) {
        seen.add(p);
        out.push({ line, path: p });
      }
    }
    // Also check Bash commands for queue file references.
    const c = entry?.message?.content;
    if (Array.isArray(c)) {
      for (const t of c) {
        if (t && t.type === 'tool_use' && t.name === 'Bash' && t.input?.command) {
          const cmd = String(t.input.command);
          // Find all paths containing 'queue/' in the command.
          const re = /(\S*queue\/\S+)/g;
          let m;
          while ((m = re.exec(cmd)) !== null) {
            const p = m[1];
            if (!seen.has(p)) {
              seen.add(p);
              out.push({ line, path: p });
            }
          }
        }
      }
    }
  }
  return out;
}

// Extract repos and files touched (non-queue, non-design-doc tool writes).
function reposAndFiles(lines) {
  const out = [];
  const seen = new Set();
  for (const { line, entry } of lines) {
    if (!entry) continue;
    for (const p of toolPaths(entry)) {
      if (/(^|\/)queue\//.test(p)) continue;
      if (/(^|\/)docs\/design\//.test(p)) continue;
      if (!seen.has(p)) {
        seen.add(p);
        out.push({ line, path: p });
      }
    }
  }
  return out;
}

// Extract design documents written.
function designDocsWritten(lines) {
  const out = [];
  const seen = new Set();
  for (const { line, entry } of lines) {
    if (!entry) continue;
    for (const p of toolPaths(entry)) {
      if (/(^|\/)docs\/design\//.test(p) && !seen.has(p)) {
        seen.add(p);
        out.push({ line, path: p });
      }
    }
  }
  return out;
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
    for (const s of apiSlugs(entry)) add(out.slugs, s);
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

// A decision is kept only if its quote is an exact substring of a user line's text (whitespace-normalized).
function keepExactQuotes(decisions, lines) {
  const userTexts = lines
    .filter(({ entry }) => entry && roleOf(entry) === 'user')
    .map(({ entry }) => textOf(entry).replace(/\s+/g, ' ').trim());
  return decisions.filter((d) => userTexts.some((t) => t.includes(d.quote)));
}

// Compute session duration from first to last timestamped line. Returns null if no timestamps.
function computeDuration(lines) {
  let first = null;
  let last = null;
  for (const { entry } of lines) {
    if (!entry) continue;
    const ts = entry.timestamp || entry.date || entry.created_at;
    if (ts) {
      const t = new Date(ts).getTime();
      if (Number.isInteger(t)) {
        if (!first || t < first) first = t;
        if (!last || t > last) last = t;
      }
    }
  }
  if (!first || !last) return null;
  const diff = last - first;
  if (diff < 0) return null;
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return `${mins}m ${remSecs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m ${remSecs}s`;
}

// Build the model prompt for summary and decisions extraction.
function buildModelPrompt(lines, topic) {
  const sample = lines.slice(0, 50).map((l) => l.raw).join('\n');
  return `You are summarizing a Claude Code session transcript. Extract:
1. A one-line summary of the session's purpose (under 100 chars).
2. Decisions made by the user/owner, each with the transcript line number and the exact quote (verbatim, whitespace-normalized).

Transcript topic: ${topic}
Transcript lines (first 50):
${sample}

Respond with JSON: {"summary": "...", "decisions": [{"line": N, "quote": "..."}]}`;
}

// Parse model response for summary and decisions.
function parseModelResponse(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const decisions = Array.isArray(parsed.decisions) ? parsed.decisions : [];
      return {
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
        decisions: decisions.filter((d) => d && typeof d.line === 'number' && typeof d.quote === 'string'),
      };
    }
  } catch {
    // Fall through to null
  }
  return null;
}

function renderChunk(from, to, ex, duration) {
  const out = [`\n## Transcript lines ${from}-${to}`];
  if (duration) out.push(`\n**Duration:** ${duration}\n`);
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
async function sweep(opts = {}) {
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
  const fromLine = lastLine + 1;
  // A journaled in-flight record for the same start line wins: a retry reuses its note and end line so it targets the same chunk.
  const inflight = prev.inflight && typeof prev.inflight === 'object' ? prev.inflight : null;
  const reuse = Boolean(inflight && inflight.from === fromLine && Number.isInteger(inflight.to) && typeof inflight.note === 'string' && inflight.note);
  const toLine = reuse ? inflight.to : all.length;
  const fresh = all.filter((l) => l.line > lastLine && l.line <= toLine);
  const ex = extract(fresh);
  const topic = extract(all).slugs[0] || 'session';
  const note = reuse ? inflight.note : prev.note || noteName(opts.now ?? Date.now(), topic);
  const notePath = path.join(secondBrainDir, MACHINE_SUBDIR, `${note}.md`);
  const duration = computeDuration(fresh);

  if (dryRun) {
    return { status: 'dry-run', note, notePath, fromLine, toLine, decisions: ex.decisions.length, duration };
  }
  if (fresh.length === 0) return { status: 'no-new-lines', note, notePath, toLine };

  // Try model call for summary and decisions (only if AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL is set).
  let modelResult = null;
  let modelUsed = false;
  if (process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL === '1') {
    try {
      const { callOnce } = require('./local-client.js');
      if (typeof callOnce === 'function') {
        const prompt = buildModelPrompt(fresh, topic);
        const result = await callOnce({ prompt });
        if (result && typeof result === 'object' && result.text) {
          modelResult = parseModelResponse(result.text);
        }
        if (modelResult) modelUsed = true;
      }
    } catch (err) {
      // Model call failed; fall through to keyword heuristic.
    }
  }

  let decisions = ex.decisions;
  let summary = '';
  if (modelResult) {
    // Use model decisions (with keepExactQuotes applied).
    decisions = keepExactQuotes(modelResult.decisions, fresh);
    summary = modelResult.summary || '';
  } else {
    // Fallback: keyword heuristic decisions (with keepExactQuotes).
    decisions = keepExactQuotes(ex.decisions, fresh);
  }

  // Build the note content with all sections.
  const chunk = renderChunk(fromLine, toLine, { ...ex, decisions }, duration);
  const summaryBlock = summary ? `\n## Summary\n\n${summary}\n` : '';
  const tasksBlock = tasksFiled(fresh).length > 0 ? `\n## Tasks Filed\n\n${tasksFiled(fresh).map((t) => `- ${t.path}`).join('\n')}\n` : '';
  const reposBlock = reposAndFiles(fresh).length > 0 ? `\n## Repos and Files\n\n${reposAndFiles(fresh).map((r) => `- ${r.path}`).join('\n')}\n` : '';
  const designBlock = designDocsWritten(fresh).length > 0 ? `\n## Design Docs Written\n\n${designDocsWritten(fresh).map((d) => `- ${d.path}`).join('\n')}\n` : '';
  // FF-3 private topic tags: the set only grows per session; only newly added tags are appended.
  const prevTags = Array.isArray(prev.tags) ? prev.tags.filter((t) => typeof t === 'string') : [];
  const textBlob = fresh.map(({ entry }) => (entry ? textOf(entry) : '')).join('\n');
  const touched = reposAndFiles(fresh).map((r) => r.path).concat(ex.queueWrites, ex.designDocs);
  const found = tagsFor(
    { repo: path.basename(path.dirname(transcriptPath)), paths: touched, text: `${textBlob}\n${summary}` },
    opts.privateTopics || loadPrivateTopics(process.env.AGENT_MANAGER_PRIVATE_TOPICS),
  );
  const tags = [...new Set([...prevTags, ...found])].sort();
  const addedTags = tags.filter((t) => !prevTags.includes(t));
  const tagsBlock = addedTags.length ? `\n${renderTagsLine(addedTags)}\n` : '';
  // FF-4 wiki links: one [[slug]] per feature slug, so discussed-in-sweep.js can find this note.
  const linkSlugs = [...new Set(ex.slugs)].filter((s) => typeof s === 'string' && s.length > 0);
  const linksBlock = linkSlugs.length ? `\n## Linked Features\n\n${linkSlugs.map((s) => `- [[${s}]]`).join('\n')}\n` : '';
  const fullContent = tagsBlock + summaryBlock + chunk + tasksBlock + reposBlock + designBlock + linksBlock;

  fs.mkdirSync(path.dirname(notePath), { recursive: true });
  // Idempotent retry: an earlier run may have appended this exact line range and then failed on a later write, leaving the cursor behind. Skip the append when the chunk header is already in the note.
  const chunkHeader = `## Transcript lines ${fromLine}-${toLine}\n`;
  const noteHasChunk = fs.existsSync(notePath) && fs.readFileSync(notePath, 'utf8').includes(chunkHeader);
  if (!noteHasChunk) {
    // Journal the intent before the append. lastLine is not advanced here, so a crash or a failed later write leaves this record for the next run to reuse, and the header guard above stops a second append.
    cursors[key] = { ...prev, inflight: { note, from: fromLine, to: toLine } };
    saveCursors(cursorFile, cursors);
    appendMarkdownLineAtomic(notePath, fullContent);
  }

  const pendingFile = path.join(pipelineDir, 'transcript-index-pending', `${key}.json`);
  const prevPending = readJsonOr(pendingFile, {});
  const prevSummary = prevPending.summary || {};
  // Decisions are keyed by line and quote so a retried run does not append the same decision twice.
  const prevDecisions = Array.isArray(prevPending.decisions) ? prevPending.decisions : [];
  const decisionKey = (d) => `${d && d.line}\u0000${d && d.quote}`;
  const seenDecisions = new Set(prevDecisions.map(decisionKey));
  const newDecisions = decisions.filter((d) => {
    const k = decisionKey(d);
    if (seenDecisions.has(k)) return false;
    seenDecisions.add(k);
    return true;
  });
  fs.mkdirSync(path.dirname(pendingFile), { recursive: true });
  writeJsonAtomicSync(pendingFile, {
    sessionId: key,
    note,
    status: modelUsed ? 'complete' : 'pending',
    lastLine: toLine,
    summary: {
      features: mergeUnique(prevSummary.features, ex.slugs),
      queueWrites: mergeUnique(prevSummary.queueWrites, ex.queueWrites),
      designDocs: mergeUnique(prevSummary.designDocs, ex.designDocs),
      repoEdits: mergeUnique(prevSummary.repoEdits, ex.repoEdits),
      text: summary,
    },
    decisions: [...prevDecisions, ...newDecisions],
    modelUsed,
    tags,
  });

  cursors[key] = { lastLine: toLine, note, tags, updatedAt: new Date(opts.now ?? Date.now()).toISOString() };
  saveCursors(cursorFile, cursors);
  return { status: 'swept', note, notePath, fromLine, toLine, decisions: decisions.length, duration, modelUsed };
}

// Trigger: called by scripts/transcript-session-end.js after the marker is written.
// Never throws; any failure is reported as a status object.
async function onTranscriptEnd(transcriptPath, opts = {}) {
  try {
    const result = await sweep({
      transcriptPath,
      repoRoot: opts.repoRoot,
      pipelineDir: opts.pipelineDir,
      cursorFile: opts.cursorFile,
      secondBrainDir: opts.secondBrainDir || process.env.AGENT_MANAGER_SECOND_BRAIN_DIR,
      now: opts.now,
      privateTopics: opts.privateTopics,
    });
    // FF-4: rebuild the 'Discussed in' sections only after the FF-2 note is written.
    if (!opts.dryRun && result.status === 'swept' && result.notePath) {
      rebuildDiscussedInSafe(result.notePath);
    }
    return result;
  } catch (err) {
    return { status: 'error', reason: err.message };
  }
}

// Lazily required: discussed-in-sweep.js requires this module, so a top-level require would be a cycle.
// A failure is logged and never changes the status returned by onTranscriptEnd.
function rebuildDiscussedInSafe(notePath) {
  try {
    const discussedIn = require('./discussed-in-sweep.js');
    return discussedIn.rebuildDiscussedIn(notePath);
  } catch (err) {
    console.log(`discussed-in: rebuild failed: ${err.message}`);
    return null;
  }
}

module.exports = {
  readTranscript, loadCursors, saveCursors, noteName, sweep, onTranscriptEnd,
  keepExactQuotes, extract, toolPaths, apiSlugs, MACHINE_SUBDIR,
  tasksFiled, reposAndFiles, designDocsWritten, computeDuration,
  buildModelPrompt, parseModelResponse, renderChunk,
};
