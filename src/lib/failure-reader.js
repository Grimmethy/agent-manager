'use strict';

// failure-reader.js -- failure causes across every registered project, for the Failures tab (Feature Forge 'A Failures tab on the dashboard', FF-1; hub HUB1166 piece 01).
// Read-only, no timer, no model call. Owner 2026-12-01: "show us the failure counts as well as ... whether the problem has been resolved"; 2026-12-03: "implement failure
// tracking into the system so that we can reduce the number of carries over time".
//
// Source: the TASK RECORDS (not src/pipeline-history.js, which is the model-call audit stream and holds no task outcomes). Every registered project's queue
// (projects.json: pipelineDir/queue; one queue read once even when two projects share it) is walked: queue/<state>/*.json, queue/drafting/<lane>/*.json and the finished
// folders queue/done/, done/_archived_no_action/, done/_superseded/, done/_archived/<sub>/. A task id met in more than one folder counts once (the record with the longest
// history wins).
//   failure event   a history entry whose stage is blocked, needs-clarification, apply-failed or plan-rejected, inside the window; its detail is classified (CATEGORIES)
//   first failure   the task's earliest failure event of all time falls inside the window; counted under that event's cause
//   passed later    the task's record has a non-null mergedAt, or a later history stage 'merged', after its first failure in the window
//   carried by hand another record whose promptContext.rawText starts with 'CARRIED BY HAND' and names the task id
//   Sonnet / Opus   carry rows of the friction ledger (agent-manager-pipeline-ops src/friction-ledger.js; written by the overseer's automatic carries): JSON lines with
//                   kind 'carry', task, failureClasses (or cause), carryModel and at; counted per class when carryModel names sonnet or opus. No file = 0, never an error.
//
//   readFailures({ days = 7, projectsPath, frictionLedgerPath, now }) -> Promise of [{ cause, failureCount, tasksHit, firstFailures, firstFailureAt, resolvedCount,
//                   carries: { byHand, sonnet, opus }, taskIds, examples, perDay: { 'YYYY-MM-DD': { events, carries } } }], most failures first
//   readFailureReport(same options, featuresDir) -> Promise of { rows: the rows above, each with grillModels, grillModels: pieces per Grill model } (FF-3)
//   readDraftingReport({ from, to, dbPath, ... }) -> { from, to, models: pieces per drafting model with outcomes and turns, turnsSource, turnsError } (FF-5, src/lib/drafting-model.js)
//   classify(detail, rec) -> cause name (rec: the record, read only when the event has no detail); CATEGORIES is the ordered rule list (first match wins); anything else is 'unclassified' (with up to 5 example task ids).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { grillModelLookup, groupByGrillModel } = require('./grill-model');
const { readImplementCalls, groupByDraftingModel } = require('./drafting-model');

const FAIL_STAGES = new Set(['blocked', 'needs-clarification', 'apply-failed', 'plan-rejected']);
const DONE_SUBDIRS = ['_archived_no_action', '_superseded'];
const MAX_EXAMPLES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

// The causes. The first group mirrors agent-manager-pipeline-ops src/failure-class.js RULES (same names and patterns); the second names failure texts seen in the
// queue records of 2026-12-03 that that classifier does not cover.
const CATEGORIES = [
  ['lane-infra-error', /agentic implement pass tagged blocker-type: infra-error|model call failed \d+ times? in a row|apply clone dirty/i],
  ['lane-not-in-harness', /not_in_harness_files/i],
  ['lane-no-edit-tools', /this session has no file-edit/i],
  ['lane-truncated-output', /^truncated output\b/im],
  ['lane-diff-truncated', /the diff was truncated to \d+ of \d+ total hunks/i],
  ['plan-missing-file', /plan cites missing-file target/i],
  ['ungrounded-fabricated-path', /ungrounded draft:\s*fabricated file path/i],
  ['ungrounded-fabricated-symbol', /ungrounded draft:\s*fabricated symbol citation/i],
  ['ungrounded-other', /ungrounded draft:/i],
  ['plan-truncated', /plan pass degenerate|plan truncated/i],
  ['files-absent', /files this task names are absent from the repo/i],
  ['ungrounded-field', /ungrounded-field:/i],
  ['stale-premise', /premise may be stale/i],
  ['decomposed-not-implemented', /decomposition into sub-tasks with no actual implementation/i],
  ['empty-diff', /empty diff|produced no diff|empty draft/i],
  ['criterion-unmet', /criterion \d+ (is unmet|requires)|criteria? (not met|unmet)/i],
  ['design-question', /design[- ]question|needs-human-decision|design-decision/i],
  // the most common texts of the last day (2026-12-03) that the rules above did not name
  ['retries-exhausted', /exhausting (redraft|apply) retries/i],
  ['ran-out-of-turns', /ran out of turns/i],
  ['not-a-real-implementation', /not a real im/i],
  ['diff-does-not-apply', /diff does not apply/i],
  ['plan-quality', /plan-quality/i],
  ['budget-exhausted', /budget[- ]exhausted/i],
  ['stacked-rebase-conflict', /prepareStackedBranch: rebase failed/i],
  ['model-call-failed', /(draft|model) call failed \d+ times/i],
  ['partial-edits', /made partial edits/i],
  ['coordinator-stuck', /coordinator stuck/i],
  ['gate-script-extract', /script-extract move/i],
  // the most common texts still 'unclassified' on 2026-12-04 (16,624 of the week's failure events; Feature Forge Failures FF-4)
  ['empty-implement-no-hits', /implementResponse is empty AND the harness search/i],
  ['self-critique-flagged', /own critique pass flagged real issues/i],
  ['critique-truncated', /critique call degenerate/i],
  ['artifact-write-failed', /writeArtifact failed/i],
  ['verification-failed', /executed verification failed/i],
  ['no-changes-claimed', /resolved no-changes-needed but the request names/i],
  ['apply-crashed', /applyDirectToMainBatch crashed/i],
  ['plan-limit-429', /review call failed \d+ times in a row[\s\S]*(plan-limit|HTTP 429)/i],
  ['review-call-failed', /review call failed \d+ times in a row/i],
  ['implement-truncated', /implement pass degenerate/i],
  ['decompose-retries-exhausted', /decompose parent exhausted retries/i],
  ['stacked-branch-prep', /^prepareStackedBranch:/i],
  ['fabricated-path-escalated', /fabricated-file-path \(model-side\)/i],
  ['unreliable-grounding', /unreliable-grounding \(harness-side\)/i],
  ['missing-code-diff', /missing-code-diff/i],
  ['external-state-needed', /requires external-state operation/i],
  // the six stuck-record categories (step 1 of 4). The drain entry reads the record's runs; the others match the text.
  ['drain-failing-every-run', (rec) => { try { const runs = rec && rec.runs; return Array.isArray(runs) && runs.length > 0 && runs.every((r) => r !== null && typeof r === 'object' && r.ok === false); } catch { return false; } }],
  ['done-pointing ledger row', /ledger row[^\n]*\b(done|finished)\b/i],
  ['needs-clarification', /needs[- ]clarification/i],
  ['parked', /\bparked\b/i],
  ['stalled', /\bstalled\b/i],
  ['blocked', /\bblocked\b/i],
];
// A needs-clarification event usually has no detail of its own: its reason is on the record (needsClarification.reason / openQuestions). An event with no text
// anywhere is 'no-reason-given' (the request's 'needs-clarification events that carry no reason at all').
const NO_REASON = 'no-reason-given';

// A function matcher reads the record; a throw counts as no match.
function matchesRecord(m, rec) { try { return m(rec) === true; } catch { return false; } }

function classify(detail, rec) {
  let text = typeof detail === 'string' ? detail : (detail == null ? '' : JSON.stringify(detail));
  if (!text.trim() && rec && typeof rec === 'object') {
    const nc = rec.needsClarification && typeof rec.needsClarification === 'object' ? rec.needsClarification : {};
    text = [nc.reason, nc.openQuestions, rec.blockedReason].filter((x) => typeof x === 'string' && x.trim()).join(' ');
    if (!text.trim()) {
      // no text anywhere: only a record-based matcher (drain) can name the event
      for (const [cause, m] of CATEGORIES) if (typeof m === 'function' && matchesRecord(m, rec)) return cause;
      return NO_REASON;
    }
  }
  for (const [cause, m] of CATEGORIES) {
    if (typeof m === 'function' ? matchesRecord(m, rec) : m.test(text)) return cause;
  }
  return 'unclassified';
}

const coreRoot = () => path.resolve(__dirname, '..', '..');
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const jsonFiles = (dir) => { try { return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => path.join(dir, n)); } catch { return []; } };
const subdirs = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)); } catch { return []; } };
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };

// Every record file of one queue: each state folder, each drafting lane folder, and the finished folders.
function recordFiles(qdir) {
  const files = [];
  for (const dir of subdirs(qdir)) {
    const name = path.basename(dir);
    if (name === 'worklogs') continue;
    files.push(...jsonFiles(dir));
    if (name === 'drafting') for (const lane of subdirs(dir)) files.push(...jsonFiles(lane));
    if (name === 'done') {
      for (const sub of DONE_SUBDIRS) files.push(...jsonFiles(path.join(dir, sub)));
      for (const sub of subdirs(path.join(dir, '_archived'))) files.push(...jsonFiles(sub));
    }
  }
  return files;
}

function loadRecords(projectsPath) {
  return loadRecordsForProjects(readJson(projectsPath));
}

// The records of one pipelineDir's queue, for the sweep: the same reader as loadRecords, with a single project whose queue is <pipelineDir>/queue.
// A pipelineDir with no queue/ folder gives an empty map (recordFiles reads nothing), not an error.
function loadRecordsFromPipelineDir(pipelineDir) {
  return loadRecordsForProjects([{ repoRoot: pipelineDir, pipelineDir }]);
}

function loadRecordsForProjects(projects) {
  const seenQueues = new Set();
  const byId = new Map();
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p || !p.repoRoot) continue;
    const qdir = path.join(p.pipelineDir || p.repoRoot, 'queue');
    const key = real(qdir);
    if (seenQueues.has(key)) continue;
    seenQueues.add(key);
    for (const file of recordFiles(qdir)) {
      const rec = readJson(file);
      if (!rec || typeof rec !== 'object') continue;
      const id = String(rec.id || path.basename(file, '.json'));
      const prev = byId.get(id);
      const len = Array.isArray(rec.history) ? rec.history.length : 0;
      if (!prev || len > (Array.isArray(prev.history) ? prev.history.length : 0)) byId.set(id, { ...rec, id });
    }
  }
  return byId;
}

function carryRows(ledgerPath) {
  let text = '';
  try { text = fs.readFileSync(ledgerPath, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && r.kind === 'carry') rows.push(r); } catch { /* a bad line is skipped */ }
  }
  return rows;
}

const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

function windowOf({ days = 7, projectsPath, frictionLedgerPath, now } = {}) {
  const nowMs = typeof now === 'number' ? now : (now instanceof Date ? now.getTime() : Date.now());
  return {
    nowMs,
    since: nowMs - days * DAY_MS,
    pPath: projectsPath || process.env.AGENT_MANAGER_PROJECTS_PATH || path.join(coreRoot(), 'projects.json'),
    lPath: frictionLedgerPath || path.join(os.homedir(), '.local', 'state', 'agent-manager', 'friction-ledger.jsonl'),
  };
}

// tasks carried by hand: a CARRIED BY HAND record naming the task id
function handCarryTexts(records) {
  const carryTexts = [];
  for (const rec of records.values()) {
    const raw = rec.promptContext && typeof rec.promptContext.rawText === 'string' ? rec.promptContext.rawText : '';
    if (raw.startsWith('CARRIED BY HAND')) carryTexts.push(raw);
  }
  return carryTexts;
}

async function readFailures(opts = {}) {
  const { nowMs, since, pPath, lPath } = windowOf(opts);
  return failureRows(loadRecords(pPath), { nowMs, since, lPath });
}

function failureRows(records, { nowMs, since, lPath }) {
  const carryTexts = handCarryTexts(records);

  const causes = new Map();
  const row = (cause) => {
    if (!causes.has(cause)) causes.set(cause, { cause, failureCount: 0, tasks: new Set(), firstFailures: 0, firstFailureAt: null, resolved: new Set(), byHand: new Set(), sonnet: 0, opus: 0, perDay: {} });
    return causes.get(cause);
  };
  const bump = (r, t, field) => { const d = dayOf(t); r.perDay[d] = r.perDay[d] || { events: 0, carries: 0 }; r.perDay[d][field] += 1; };

  for (const rec of records.values()) {
    const history = Array.isArray(rec.history) ? rec.history : [];
    const fails = history.map((h) => ({ h, t: ms(h && h.at) })).filter((x) => x.h && FAIL_STAGES.has(x.h.stage) && x.t !== null);
    if (!fails.length) continue;
    const firstEver = fails.reduce((a, b) => (b.t < a.t ? b : a));
    const inWindow = fails.filter((x) => x.t >= since && x.t <= nowMs);
    if (!inWindow.length) continue;
    const firstInWindow = inWindow.reduce((a, b) => (b.t < a.t ? b : a));
    const mergedAt = ms(rec.mergedAt);
    const mergedLater = history.some((h) => h && h.stage === 'merged' && (ms(h.at) || 0) > firstInWindow.t);
    const passed = (mergedAt !== null && mergedAt > firstInWindow.t) || mergedLater;
    const carried = carryTexts.some((t) => t.includes(rec.id));
    for (const { h, t } of inWindow) {
      const r = row(classify(h.detail, rec));
      r.failureCount += 1;
      r.tasks.add(rec.id);
      if (r.firstFailureAt === null || t < ms(r.firstFailureAt)) r.firstFailureAt = new Date(t).toISOString();
      if (passed) r.resolved.add(rec.id);
      if (carried) r.byHand.add(rec.id);
      bump(r, t, 'events');
    }
    if (firstEver.t >= since && firstEver.t <= nowMs) row(classify(firstEver.h.detail, rec)).firstFailures += 1;
  }

  for (const c of carryRows(lPath)) {
    const t = ms(c.at);
    if (t === null || t < since || t > nowMs) continue;
    const model = String(c.carryModel || '').toLowerCase();
    const which = model.includes('opus') ? 'opus' : model.includes('sonnet') ? 'sonnet' : null;
    if (!which) continue;
    const classes = Array.isArray(c.failureClasses) && c.failureClasses.length ? c.failureClasses : [c.cause || 'unclassified'];
    for (const cls of new Set(classes.map(String))) { const r = row(cls); r[which] += 1; bump(r, t, 'carries'); }
  }

  return [...causes.values()].map((r) => ({
    cause: r.cause,
    failureCount: r.failureCount,
    tasksHit: r.tasks.size,
    firstFailures: r.firstFailures,
    firstFailureAt: r.firstFailureAt,
    resolvedCount: r.resolved.size,
    carries: { byHand: r.byHand.size, sonnet: r.sonnet, opus: r.opus },
    taskIds: [...r.tasks].sort(),
    examples: r.cause === 'unclassified' ? [...r.tasks].sort().slice(0, MAX_EXAMPLES) : [],
    perDay: r.perDay,
  })).sort((a, b) => b.failureCount - a.failureCount || a.cause.localeCompare(b.cause));
}

// The Feature Forge folder: the registered feature-forge project's features/, else the sibling checkout's.
function defaultFeaturesDir(pPath) {
  const projects = readJson(pPath);
  const ff = (Array.isArray(projects) ? projects : []).find((p) => p && p.repoRoot && path.basename(p.repoRoot) === 'feature-forge');
  return path.join(ff ? ff.repoRoot : path.join(coreRoot(), '..', 'feature-forge'), 'features');
}

// FF-3: the cause rows of readFailures, each with grillModels { '<Grill model>': tasks hit }, plus grillModels: the Feature Forge pieces grouped by the
// model that grilled their feature (src/lib/grill-model.js). One read of the queues serves both.
async function readFailureReport(opts = {}) {
  const { nowMs, since, pPath, lPath } = windowOf(opts);
  const records = loadRecords(pPath);
  const modelOf = grillModelLookup(records, opts.featuresDir || defaultFeaturesDir(pPath));
  const rows = failureRows(records, { nowMs, since, lPath }).map((r) => {
    const counts = {};
    for (const id of r.taskIds) { const m = modelOf(id); counts[m] = (counts[m] || 0) + 1; }
    return { ...r, grillModels: counts };
  });
  const carryTexts = handCarryTexts(records);
  const ledger = new Map();
  for (const c of carryRows(lPath)) {
    const t = ms(c.at);
    const id = String(c.task || c.taskId || '');
    if (!id || t === null || t < since || t > nowMs) continue;
    const model = String(c.carryModel || '').toLowerCase();
    const which = model.includes('opus') ? 'opus' : model.includes('sonnet') ? 'sonnet' : null;
    if (which && ledger.get(id) !== 'opus') ledger.set(id, which);
  }
  const grillModels = groupByGrillModel({
    records, modelOf, since, nowMs, failStages: FAIL_STAGES,
    isCarriedByHand: (id) => carryTexts.some((t) => t.includes(id)),
    ledgerModel: (id) => ledger.get(id) || null,
    classifyFirst: (rec, event) => classify(event.detail, rec),
  });
  return { rows, grillModels };
}

// 'YYYY-MM-DD' (UTC) -> the day's start in ms, or null for anything else (a date that does not exist counts as invalid).
function dayStart(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const t = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === text ? t : null;
}

// FF-5: pieces grouped by the lane model that drafted them, with each outcome and the turns per implement run. from/to: 'YYYY-MM-DD' (UTC, both days
// included), either may be empty (no from = days back from now, default 7; no to = now). An invalid date throws an Error naming it. A model-stats.db that
// cannot be read does not throw: turnsError says why and the turns come from the task records.
async function readDraftingReport(opts = {}) {
  const { nowMs, since: defaultSince, pPath, lPath } = windowOf(opts);
  let since = defaultSince;
  let until = nowMs;
  if (opts.from) { since = dayStart(opts.from); if (since === null) throw new Error(`invalid from date '${opts.from}' (use YYYY-MM-DD)`); }
  if (opts.to) { const t = dayStart(opts.to); if (t === null) throw new Error(`invalid to date '${opts.to}' (use YYYY-MM-DD)`); until = t + DAY_MS - 1; }
  if (since > until) throw new Error(`from ${opts.from} is after to ${opts.to}`);
  const records = loadRecords(pPath);
  const carryTexts = handCarryTexts(records);
  const ledger = new Map();
  for (const c of carryRows(lPath)) {
    const t = ms(c.at);
    const id = String(c.task || c.taskId || '');
    if (!id || t === null) continue;
    const model = String(c.carryModel || '').toLowerCase();
    const which = model.includes('opus') ? 'opus' : model.includes('sonnet') ? 'sonnet' : null;
    if (which && ledger.get(id) !== 'opus') ledger.set(id, which);
  }
  const dbPath = opts.dbPath || process.env.AGENT_MANAGER_MODEL_STATS_DB_PATH || path.join(coreRoot(), 'model-stats.db');
  const grouped = groupByDraftingModel({
    records, db: readImplementCalls(dbPath), since, until, failStages: FAIL_STAGES,
    isCarriedByHand: (id) => carryTexts.some((t) => t.includes(id)),
    ledgerModel: (id) => ledger.get(id) || null,
  });
  return { from: new Date(since).toISOString().slice(0, 10), to: new Date(until).toISOString().slice(0, 10), ...grouped };
}

module.exports = { readFailures, readFailureReport, readDraftingReport, loadRecordsFromPipelineDir, classify, CATEGORIES, FAIL_STAGES, NO_REASON };
