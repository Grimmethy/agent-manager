'use strict';

// local-tool-task-tools.js -- extracted from src/local-tool-client.js ([[hub-task-integration]] node-module decompose).

const { isGitWriteRequest, GIT_WRITE_REQUEST_REFUSAL } = require('./lib/git-ownership.js');
const path = require('path');
const fs = require('fs');
const { findTaskAnywhere, QUEUE_STATES } = require('./task-anywhere.js');
const { lineMatches } = require('./text-match.js');
const { getConfig } = require('./config.js');
const { queueAdhocTask } = require('./queue-adhoc-task.js');
const { listProjects, resolveProject, projectForText } = require('./chat-projects.js');
const { resolveInsideRepo, resolveInsideRoots, rootsAndArgs, boundWindow, readFileTool, listDirectoryTool, listRootsTool, capBashOutput, writeFileTool, editFileTool, withApplyLock, runBashTool, MAX_READ_FILE_CHARS, READ_FILE_DEFAULT_LINES, READ_FILE_MAX_LINES, APPLY_LOCK_PATH, APPLY_LOCK_CHILD_FD, RISKY_GIT_COMMAND_RE, CHAT_BASH_TIMEOUT_MS, MAX_BASH_OUTPUT_CHARS } = require('./local-tool-fs-tools.js');

const READ_TASK_SECTIONS = { plan: 'planResponse', implement: 'implementResponse', blockedReason: 'blockedReason', history: 'history' };

const MAX_SEARCH_TASK_RESULTS = 15;

function taskSummary(data, fallbackId) {
  return {
    id: data.id || fallbackId,
    title: data.title,
    domain: data.domain,
    source: data.source,
    status: data.status,
    blockedReason: data.blockedReason,
    blockedStage: data.blockedStage,
    branch: data.branch,
    compareUrl: data.compareUrl,
    doneMarker: data.doneMarker,
    createdAt: data.createdAt,
    reviewedAt: data.reviewedAt,
    appliedAt: data.appliedAt,
    localRejectCount: data.localRejectCount != null ? data.localRejectCount : data.ornithRejectCount,
    needsClarification: data.needsClarification,
    stalenessFlag: data.stalenessFlag,
    contextTrimFlag: data.contextTrimFlag,
    subTasks: data.subTasks,
    progress: data.progress,
    coordinatorBlocked: data.coordinatorBlocked,
  };
}

function formatTaskHistory(history) {
  if (!Array.isArray(history)) return '';
  return history.map((h) => `${h.at || ''} [${h.stage || ''}]${h.detail ? ` -- ${h.detail}` : ''}`).join('\n');
}

function windowSectionText(text, offset, limit) {
  const lines = (text || '').split('\n');
  const totalLines = lines.length;
  const windowGiven = offset != null || limit != null;
  let off = Number.isFinite(offset) ? Math.floor(offset) : 1;
  if (off < 1) off = 1;
  let lim = Number.isFinite(limit) ? Math.floor(limit) : READ_FILE_DEFAULT_LINES;
  if (lim < 1) lim = 1;
  if (lim > READ_FILE_MAX_LINES) lim = READ_FILE_MAX_LINES;

  if (off > totalLines) {
    return { content: '', offset: off, limit: lim, totalLines, nextOffset: null, truncated: false };
  }
  const endLine = Math.min(totalLines, off - 1 + lim);
  const { slice, truncated, returnedThrough } = boundWindow(lines, off, endLine);
  const nextOffset = returnedThrough < totalLines ? returnedThrough + 1 : null;
  const out = { content: slice, offset: off, limit: lim, totalLines, nextOffset, truncated };
  if (nextOffset != null) {
    out.notice = windowGiven
      ? `showing lines ${off}-${returnedThrough} of ${totalLines}. Re-call with offset=${nextOffset} for the next window.`
      : `showing 1-${returnedThrough} of ${totalLines} lines; re-call with offset=${nextOffset} to page further (limit up to ${READ_FILE_MAX_LINES}).`;
  }
  return out;
}

function readTaskTool(pipelineDir, { taskId, section, offset, limit } = {}) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return { error: 'read_task requires a non-empty "taskId" argument' };
  }
  if (section != null && !Object.prototype.hasOwnProperty.call(READ_TASK_SECTIONS, section)) {
    return { error: `unknown section '${section}'. Valid sections: ${Object.keys(READ_TASK_SECTIONS).join(', ')}, or omit section for a summary.` };
  }
  const found = findTaskAnywhere(pipelineDir, taskId);
  if (!found) {
    return { error: `task ${taskId} not found in any queue state` };
  }
  const { data, foundState } = found;
  if (!section) {
    return { ...taskSummary(data, taskId), foundState };
  }
  const field = READ_TASK_SECTIONS[section];
  const raw = field === 'history' ? formatTaskHistory(data.history) : data[field];
  if (!raw) {
    return { error: `task ${taskId} has no ${section} content`, foundState };
  }
  return { taskId, foundState, section, ...windowSectionText(raw, offset, limit) };
}

function candidateTaskFiles(pipelineDir, state) {
  const qdir = path.join(pipelineDir, 'queue');
  const out = []; // [{ fullPath, foundState }]
  const addDir = (dirPath, foundState) => {
    let names;
    try { names = fs.readdirSync(dirPath); } catch { return; }
    for (const name of names) {
      if (name.endsWith('.json')) out.push({ fullPath: path.join(dirPath, name), foundState });
    }
  };
  if (state === 'drafting') {
    const draftingRoot = path.join(qdir, 'drafting');
    let lanes;
    try { lanes = fs.readdirSync(draftingRoot, { withFileTypes: true }); } catch { lanes = []; }
    for (const lane of lanes) {
      if (lane.isDirectory()) addDir(path.join(draftingRoot, lane.name), `drafting:${lane.name}`);
    }
  } else if (state === 'adhoc') {
    addDir(path.join(qdir, 'adhoc'), 'adhoc');
  } else if (QUEUE_STATES.includes(state)) {
    addDir(path.join(qdir, state), state);
  }
  return out;
}

function archivedTaskFiles(pipelineDir) {
  const qdir = path.join(pipelineDir, 'queue');
  const out = [];
  const noActionDir = path.join(qdir, 'done', '_archived_no_action');
  let names;
  try { names = fs.readdirSync(noActionDir); } catch { names = []; }
  for (const name of names) {
    if (name.endsWith('.json')) out.push({ fullPath: path.join(noActionDir, name), foundState: 'archived' });
  }
  const datedRoot = path.join(qdir, 'done', '_archived');
  let months;
  try { months = fs.readdirSync(datedRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { months = []; }
  for (const month of months) {
    const monthDir = path.join(datedRoot, month);
    let files;
    try { files = fs.readdirSync(monthDir); } catch { continue; }
    for (const name of files) {
      if (name.endsWith('.json')) out.push({ fullPath: path.join(monthDir, name), foundState: 'archived' });
    }
  }
  return out;
}

function searchTasksTool(pipelineDir, { query, state, includeArchived, similar = false, source } = {}) {
  if (typeof query !== 'string' || !query.trim()) {
    return { error: 'search_tasks requires a non-empty "query" argument' };
  }
  const validStates = ['drafting', 'adhoc', ...QUEUE_STATES];
  let candidates = [];
  if (state != null) {
    if (state.startsWith('drafting:')) {
      const lane = state.slice('drafting:'.length);
      candidates = candidateTaskFiles(pipelineDir, 'drafting').filter((c) => c.foundState === `drafting:${lane}`);
    } else if (validStates.includes(state)) {
      candidates = candidateTaskFiles(pipelineDir, state);
    } else {
      return { error: `unknown state '${state}'. Valid: ${validStates.join(', ')}, a 'drafting:<lane>' name, or omit to search everywhere live.` };
    }
  } else {
    candidates = [
      ...candidateTaskFiles(pipelineDir, 'drafting'),
      ...QUEUE_STATES.flatMap((s) => candidateTaskFiles(pipelineDir, s)),
      ...candidateTaskFiles(pipelineDir, 'adhoc'),
    ];
  }
  if (includeArchived) candidates = [...candidates, ...archivedTaskFiles(pipelineDir)];

  // similar mode: rank ALL candidates first, then cap, so a late/archived/body-only match is not dropped by file order.
  if (similar === true) {
    const { rankTasks, DUPLICATE_SCORE } = require('./task-similarity.js');
    const docs = [];
    const byKey = new Map();
    for (const { fullPath, foundState } of candidates) {
      let data;
      try { data = JSON.parse(fs.readFileSync(fullPath, 'utf8')); } catch { continue; }
      const fallbackId = path.basename(fullPath, '.json');
      const id = data.id || fallbackId;
      if (byKey.has(id)) continue;
      const summary = { ...taskSummary(data, fallbackId), foundState };
      byKey.set(id, summary);
      docs.push({ id, title: data.title || '', promptContext: data.promptContext, state: foundState });
    }
    const ranked = rankTasks(query, docs, { limit: MAX_SEARCH_TASK_RESULTS });
    const results = ranked.map((r) => ({ ...byKey.get(r.id), score: r.score, matchedOn: r.matchedOn }));
    if (results.length > 0 && results[0].score < DUPLICATE_SCORE) results[0].note = 'no close match';
    return { results };
  }

  const results = [];
  for (const { fullPath, foundState } of candidates) {
    if (results.length >= MAX_SEARCH_TASK_RESULTS) break;
    let data;
    try { data = JSON.parse(fs.readFileSync(fullPath, 'utf8')); } catch { continue; }
    const fallbackId = path.basename(fullPath, '.json');
    // Optional top-level source filter (case-insensitive). Omitted (undefined/null) = no filter, so behavior is unchanged.
    if (source != null && String(data.source ?? '').toLowerCase() !== String(source).toLowerCase()) continue;
    const haystack = `${data.title || ''} ${data.id || fallbackId}`;
    if (!lineMatches(haystack, query)) continue;
    results.push({ ...taskSummary(data, fallbackId), foundState });
  }
  return { results };
}

function realDir(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); }
}

// `project` (label or repo root, from list_projects) files the task into THAT project's queue with its task-domains.json. Omitted: today's target (the
// pipelineDir argument), but a text whose absolute paths all belong to ONE other registered project is refused instead of landing in the wrong queue
// (2026-10-25: two tasks about the chat plugin repo went into agent-manager's own queue). `opts` is for tests: { projects, defaultDomainsPath }.
// search_tasks with project "all": every registered project's queue (one search per distinct pipeline dir), each hit tagged with its project label,
// at most MAX_SEARCH_TASK_RESULTS in total. `opts.projects` is for tests.
function searchTasksAllProjects(args, opts = {}) {
  const projects = opts.projects || listProjects();
  const seen = new Set();
  const results = [];
  for (const project of projects) {
    if (results.length >= MAX_SEARCH_TASK_RESULTS) break;
    const dir = realDir(project.pipelineDir);
    if (seen.has(dir)) continue;
    seen.add(dir);
    const found = searchTasksTool(project.pipelineDir, args);
    if (found.error) return found;
    for (const hit of found.results) {
      if (results.length >= MAX_SEARCH_TASK_RESULTS) break;
      results.push({ ...hit, project: project.label });
    }
  }
  return { results };
}

// Records a duplicate-gate history event on the candidate task's own file (a dismissed task has no record of its own).
// Best-effort: a failing write never changes the dismiss-or-queue decision.
function recordGateEvent(entry, stage, detail, opts) {
  try {
    const { appendHistoryEvent } = require('./task-history.js');
    const writer = opts.appendHistoryEvent || appendHistoryEvent;
    const data = JSON.parse(fs.readFileSync(entry.fullPath, 'utf8'));
    writer(data, stage, JSON.stringify(detail));
    fs.writeFileSync(entry.fullPath, JSON.stringify(data, null, 2));
  } catch (e) {
    console.warn(`[queue_reviewed_task] could not record ${stage} for ${detail.candidateId}:`, e && e.message ? e.message : String(e));
  }
}

// Returns a dismissal result when a same-source duplicate exists, else null. Throws only on unexpected errors (caller falls through).
function duplicateGate(pipelineDir, title, description, opts = {}) {
  // What queueAdhocTask stamps on every record it writes; opts.source overrides (tests / other callers).
  const newSource = opts.source !== undefined ? opts.source : 'manual';
  if (!newSource) return null;
  const sim = require('./task-similarity.js');
  const rank = opts.rankTasks || sim.rankTasks;
  const threshold = opts.duplicateScore !== undefined ? opts.duplicateScore : sim.DUPLICATE_SCORE;
  const { sharesDistinctivePhrase: phraseFn } = require('./text-similarity.js');
  const query = `${title} ${description.slice(0, 600)}`;

  const docs = [];
  const byId = new Map();
  const files = [
    ...candidateTaskFiles(pipelineDir, 'drafting'),
    ...QUEUE_STATES.flatMap((s) => candidateTaskFiles(pipelineDir, s)),
    ...candidateTaskFiles(pipelineDir, 'adhoc'),
  ];
  for (const { fullPath, foundState } of files) {
    let data;
    try { data = JSON.parse(fs.readFileSync(fullPath, 'utf8')); } catch { continue; }
    const id = data.id || path.basename(fullPath, '.json');
    if (byId.has(id)) continue;
    byId.set(id, { fullPath, source: data.source, title: data.title || '' });
    docs.push({ id, title: data.title || '', promptContext: data.promptContext, state: foundState });
  }
  if (docs.length === 0) return null;

  const ranked = rank(query, docs, { limit: 5 }) || [];
  let dismissal = null;
  for (const r of ranked) {
    if (!(r.score >= threshold)) continue;
    const entry = byId.get(r.id);
    if (!entry) continue;
    const candidateSource = r.source !== undefined ? r.source : entry.source;
    const phrase = r.sharesDistinctivePhrase !== undefined ? r.sharesDistinctivePhrase : Boolean(phraseFn(query, entry.title));
    const detail = { newTitle: title, candidateId: r.id, score: r.score, matchedOn: r.matchedOn, sharesDistinctivePhrase: phrase, source: candidateSource };
    const dismiss = !dismissal && candidateSource === newSource && phrase === true && r.matchedOn !== 'id';
    if (dismiss) dismissal = detail;
    recordGateEvent(entry, dismiss ? 'duplicate-dismissed' : 'near-miss', detail, opts);
  }
  if (!dismissal) return null;
  return {
    dismissedAsDuplicateOf: dismissal.candidateId,
    score: dismissal.score,
    matchedOn: dismissal.matchedOn,
    message: `Not queued: this looks like a duplicate of ${dismissal.candidateId} (score ${dismissal.score}). If it is genuinely different, reword the title/description and call again.`,
  };
}

function queueReviewedTaskTool(pipelineDir, { title, description, project, dependsOn }, opts = {}) {
  if (typeof title !== 'string' || !title.trim()) return { error: 'queue_reviewed_task requires a non-empty "title" argument' };
  if (typeof description !== 'string' || !description.trim()) return { error: 'queue_reviewed_task requires a non-empty "description" argument' };
  // dependsOn validation: must be an array of strings if provided, each referencing a real task
  if (dependsOn !== undefined && !Array.isArray(dependsOn)) return { error: 'queue_reviewed_task dependsOn must be an array of task ids (or omitted)' };
  if (Array.isArray(dependsOn) && dependsOn.length > 0) {
    if (!dependsOn.every((id) => typeof id === 'string' && id.trim())) {
      return { error: 'queue_reviewed_task dependsOn entries must be non-empty strings (task ids)' };
    }
  }
  if (isGitWriteRequest({ title, description })) return { error: GIT_WRITE_REQUEST_REFUSAL };
  const projects = opts.projects || listProjects();
  let target = { pipelineDir, domainsPath: null, label: null }; // domainsPath null = the process default, looked up only when a task is really queued
  if (typeof project === 'string' && project.trim()) {
    const resolved = resolveProject(project, projects);
    if (resolved.error) return { error: resolved.error };
    target = { pipelineDir: resolved.project.pipelineDir, domainsPath: resolved.project.domainsPath, label: resolved.project.label };
  } else {
    const owner = projectForText(`${title}\n${description}`, projects);
    if (owner && realDir(owner.pipelineDir) !== realDir(pipelineDir)) {
      return { error: `this task is about the project "${owner.label}" (paths under ${owner.repoRoot}) but would be queued to a different project's queue; call again with project: "${owner.label}"` };
    }
  }
  // Validate dependsOn ids exist in the target project's queue/done/
  if (Array.isArray(dependsOn) && dependsOn.length > 0) {
    const unresolved = dependsOn.filter((depId) => {
      const found = findTaskAnywhere(target.pipelineDir, depId);
      return !found;
    });
    if (unresolved.length > 0) {
      return { error: `queue_reviewed_task: dependsOn references unknown task id(s): ${unresolved.join(', ')} -- none of these exist in the target project's queue or done/` };
    }
  }
  // Duplicate gate: dismiss only a near-certain duplicate from the SAME source; everything else queues as before.
  // Best-effort -- any failure inside it falls through to queueing so a broken gate never drops a task.
  try {
    const dismissed = duplicateGate(target.pipelineDir, title, description, opts);
    if (dismissed) return dismissed;
  } catch (e) {
    console.warn('[queue_reviewed_task] duplicate gate failed, queueing anyway:', e && e.message ? e.message : String(e));
  }
  try {
    // premiumPriority: true (2026-09-16, Grimmethy: "any tasks that chat is working on
    // directly should be labelled premium priority") -- every task Chat itself queues
    // is, by construction, something a human is actively watching Chat work on right
    // now, not a background-priority idea to triage eventually. See
    // queueAdhocTask()'s own header for what this field does.
    const { record } = queueAdhocTask(
      { title, promptContext: { rawText: description, raisedFrom: 'chat' }, premiumPriority: true, premiumSetBy: 'chat-queue', dependsOn: Array.isArray(dependsOn) && dependsOn.length > 0 ? dependsOn : undefined, ...(target.label ? { project: target.label } : {}) },
      { pipelineDir: target.pipelineDir, domainsPath: target.domainsPath || opts.defaultDomainsPath || getConfig().domainsPath },
    );
    const where = target.label ? ` in project "${target.label}"` : '';
    return { queuedTaskId: record.id, ...(target.label ? { project: target.label } : {}), message: `Queued as ${record.id}${where} (premium priority) -- it will go through the normal review pipeline (see the Adhoc Tasks tab).` };
  } catch (e) {
    return { error: `failed to queue task: ${e.message}` };
  }
}

module.exports = { searchTasksAllProjects, taskSummary, formatTaskHistory, windowSectionText, readTaskTool, candidateTaskFiles, archivedTaskFiles, searchTasksTool, queueReviewedTaskTool, duplicateGate, READ_TASK_SECTIONS, MAX_SEARCH_TASK_RESULTS };
