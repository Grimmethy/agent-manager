'use strict';

// stall-facts.js -- builds one small fact sheet for a stalled task. Pure: no fs, no timers, no processes, no model call.
// Every outside lookup goes through `deps`:
//   deps.taskState(id)      -> the queue state of a dependency (a string). Throws or returns nothing -> state 'unknown'.
//   deps.managerActions(id) -> the earlier manager actions on the task (an array of strings).
// A field absent from the record is listed under `missing`; nothing here throws for a missing field.
// A field longer than FIELD_CHARS is cut to FIELD_CHARS and its name is listed under `cut`.

const FIELD_CHARS = 1200;
const HISTORY_LINES = 5;
const FILE_RE = /(?<![\w./-])((?:[\w@.-]+\/)*[\w@.-]+\.(?:js|mjs|cjs|ts|tsx|py|sh|json|jsonl|css|html|yml|yaml|md))(?![\w])/g;
const DIFF_FILE_RE = /^diff --git a\/(\S+) b\//gm;

function present(v) {
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
}

function firstPresent(...vals) {
  for (const v of vals) if (present(v)) return v;
  return undefined;
}

function cutText(name, text, cut) {
  const s = String(text);
  if (s.length <= FIELD_CHARS) return s;
  cut.push(name);
  return s.slice(0, FIELD_CHARS);
}

function uniqueInOrder(items) {
  return [...new Set(items)];
}

function stallFacts(record, stalled, deps) {
  const rec = record && typeof record === 'object' ? record : {};
  const st = stalled && typeof stalled === 'object' ? stalled : {};
  const d = deps && typeof deps === 'object' ? deps : {};
  const ctx = rec.promptContext && typeof rec.promptContext === 'object' ? rec.promptContext : {};
  const missing = [];
  const cut = [];

  // stage: the stall's own stage, else the record's stage
  const stage = firstPresent(st.stage, rec.stage);
  if (!present(stage)) missing.push('stage');

  // the full stop text: the block reason, else the question a task needs answered
  const stopRaw = firstPresent(rec.blockedReason, rec.needsClarification);
  const stopText = present(stopRaw) ? cutText('stopText', stopRaw, cut) : null;
  if (!present(stopRaw)) missing.push('stopText');

  // the last HISTORY_LINES history lines, one per line
  let historyText = null;
  if (Array.isArray(rec.history)) {
    const lines = rec.history.slice(-HISTORY_LINES).map((h) => {
      const e = h && typeof h === 'object' ? h : {};
      return `${String(e.stage ?? '?')} ${String(e.at ?? '?')} ${String(e.detail ?? '')}`.trim();
    });
    historyText = cutText('history', lines.join('\n'), cut);
  } else {
    missing.push('history');
  }

  // the acceptance list, one criterion per line
  const ac = firstPresent(ctx.acceptanceCriteria, rec.acceptanceCriteria);
  let criteria = null;
  if (Array.isArray(ac)) criteria = ac.map(String);
  else if (present(ac)) {
    criteria = String(ac)
      .split(/\r?\n/)
      .map((s) => s.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
      .filter(Boolean);
  }
  if (!criteria) missing.push('acceptance');
  const acceptance = criteria ? cutText('acceptance', criteria.join('\n'), cut) : null;

  // named files: source paths mentioned in the title and the request text
  if (!present(ctx.rawText)) missing.push('promptContext.rawText');
  const namedSource = [rec.title, ctx.rawText].filter(present).map(String).join('\n');
  const namedFiles = uniqueInOrder(Array.from(namedSource.matchAll(FILE_RE), (m) => m[1]));

  // the state of each task in dependsOn
  const taskId = firstPresent(st.taskId, rec.id);
  if (!present(taskId)) missing.push('taskId');
  if (!Array.isArray(rec.dependsOn)) missing.push('dependsOn');
  const hasTaskState = typeof d.taskState === 'function';
  if (!hasTaskState) missing.push('deps.taskState');
  const dependencies = (Array.isArray(rec.dependsOn) ? rec.dependsOn : []).map((id) => {
    let state;
    try {
      state = hasTaskState ? d.taskState(id) : undefined;
    } catch (e) {
      state = undefined;
    }
    if (!present(state)) {
      missing.push(`dependency ${String(id)}`);
      return { id: String(id), state: 'unknown' };
    }
    return { id: String(id), state: String(state) };
  });

  // earlier manager actions on this task
  let managerActions = [];
  if (typeof d.managerActions === 'function') {
    try {
      const a = d.managerActions(taskId);
      managerActions = Array.isArray(a) ? a.map(String) : [];
    } catch (e) {
      missing.push('managerActions');
    }
  } else {
    missing.push('deps.managerActions');
  }

  // file names of the kept diff
  if (!present(rec.rawDiff)) missing.push('rawDiff');
  const keptDiffFiles = present(rec.rawDiff)
    ? uniqueInOrder(Array.from(String(rec.rawDiff).matchAll(DIFF_FILE_RE), (m) => m[1]))
    : [];

  return {
    stage: present(stage) ? String(stage) : null,
    stopText,
    history: historyText,
    acceptance,
    namedFiles,
    dependencies,
    managerActions,
    keptDiffFiles,
    cut,
    missing,
  };
}

module.exports = { stallFacts, FIELD_CHARS, HISTORY_LINES };
