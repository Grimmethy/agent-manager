'use strict';

// Developer-case log (step 1 of 8 of the developer-case chain): an append-only NDJSON log, one line per developer case.
// Same shape as src/tool-loop-audit.js. Each line holds only the eight fields in FIELDS (ids, classes, outcome and a
// timestamp), never task text, file paths or tool arguments.
//
// On by default; AGENT_MANAGER_DEVELOPER_CASES=off (or 0/false) disables it, read at write time. Best-effort: a write
// failure warns (no paths, no task text) and returns false. Nothing here runs on a timer: writes happen when
// logDeveloperCase is called, reads happen only in the CLI.
//
// CLI: node src/developer-case-log.js [days] [--json]
//      node src/developer-case-log.js --line <pipelineDir>...   one line over all these projects (the Workers tab, GET /api/developer-cases)

const fs = require('fs');
const path = require('path');
const { parseEnumEnv } = require('./config.js');

const DEVELOPER_CASES_ENV = 'AGENT_MANAGER_DEVELOPER_CASES';
const AUDIT_FILENAME = 'developer-case-audit.log';
const ESCALATION_AUDIT_FILENAME = 'developer-escalation-audit.log';
const CUT_SMALLER_OUTCOME = 'cut-smaller';
const DEVELOPER_CASES_ALLOWED = ['on', 'off', '0', 'false'];
const FIELDS = ['at', 'type', 'taskId', 'featureId', 'level', 'causeClass', 'action', 'outcome'];
const LEVELS = ['feature-developer', 'general-developer', 'design-gap'];
const UNKNOWN = 'unknown';
const SOLVED_OUTCOME = 'solved';
const OPEN_OUTCOME = 'open';
const LINKED_OUTCOME = 'linked';
const DAY_MS = 86400000;

function isDeveloperCaseLogEnabled() {
  const v = parseEnumEnv(DEVELOPER_CASES_ENV, DEVELOPER_CASES_ALLOWED, 'on');
  return v !== 'off' && v !== '0' && v !== 'false';
}

function developerCaseAuditPath(pipelineDir) {
  return path.join(pipelineDir, 'instances', AUDIT_FILENAME);
}

function defaultPipelineDir() {
  return process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT || process.cwd();
}

// Copies only the allowed fields. Anything else on the caller's object is dropped, never written.
function pickFields(entry) {
  const out = {};
  for (const k of FIELDS) {
    if (entry && entry[k] !== undefined) out[k] = entry[k];
  }
  if (!out.at) out.at = new Date().toISOString();
  return out;
}

// Best-effort append. Returns true when a line was written, false when disabled or on failure. Never throws.
function logDeveloperCase(entry, pipelineDir = defaultPipelineDir()) {
  try {
    if (!isDeveloperCaseLogEnabled()) return false;
    const file = developerCaseAuditPath(pipelineDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(pickFields(entry))}\n`);
    return true;
  } catch (err) {
    console.warn(`developer-case-log: could not append a case (${err && err.code ? err.code : 'error'}); the case was not logged`);
    return false;
  }
}

function escalationAuditPath(pipelineDir) {
  return path.join(pipelineDir, 'instances', ESCALATION_AUDIT_FILENAME);
}

// One escalation step (outcome: 'escalate', 'cut-smaller', 'failed', or 'diagnosed-with-better-task' when a bigger model returns a diagnosis and a better task).
// Writes only the six escalation fields, to its own file. caseToShrink is true only for 'cut-smaller'. Same switch as logDeveloperCase. Best-effort: never throws.
function logEscalationStep(entry, pipelineDir = defaultPipelineDir()) {
  try {
    if (!isDeveloperCaseLogEnabled()) return false;
    const e = entry || {};
    const record = {
      at: e.at || new Date().toISOString(),
      taskId: e.taskId,
      level: e.level,
      findings: Array.isArray(e.findings) ? e.findings.slice() : [],
      outcome: e.outcome,
      caseToShrink: e.outcome === CUT_SMALLER_OUTCOME,
    };
    const file = escalationAuditPath(pipelineDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
    return true;
  } catch (err) {
    console.warn(`developer-case-log: could not append an escalation step (${err && err.code ? err.code : 'error'}); the step was not logged`);
    return false;
  }
}

// Reads the log. days (optional) keeps entries newer than that many days; entries with an unparseable timestamp are
// kept, not dropped. Malformed lines are skipped and counted.
function readDeveloperCaseLog(pipelineDir, { days, now = Date.now() } = {}) {
  const out = { entries: [], malformed: 0 };
  let raw;
  try {
    raw = fs.readFileSync(developerCaseAuditPath(pipelineDir), 'utf8');
  } catch {
    return out;
  }
  const sinceMs = Number.isFinite(days) && days > 0 ? now - days * DAY_MS : null;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { out.malformed += 1; continue; }
    if (!e || typeof e !== 'object' || Array.isArray(e)) { out.malformed += 1; continue; }
    if (sinceMs != null) {
      const t = new Date(e.at).getTime();
      if (Number.isFinite(t) && t < sinceMs) continue;
    }
    out.entries.push(e);
  }
  return out;
}

function bump(map, key, solved) {
  const k = key == null || key === '' ? UNKNOWN : String(key);
  const row = map[k] || (map[k] = { total: 0, solved: 0 });
  row.total += 1;
  if (solved) row.solved += 1;
}

// Counts every entry that says how a case ended or was tried (not 'open' or 'linked' rows): total, solved, open, and per level and per cause. 'open' is the number of distinct taskIds with an open row and no counted row. A level that is not one of LEVELS,
// or a missing causeClass, lands in the 'unknown' bucket -- nothing is filtered out by value.
function countSolves(entries) {
  const counts = { total: 0, solved: 0, open: 0, byLevel: {}, byCause: {} };
  const openTasks = new Set();
  const countedTasks = new Set();
  for (const [i, e] of (Array.isArray(entries) ? entries : []).entries()) {
    if (e.outcome === OPEN_OUTCOME || e.outcome === LINKED_OUTCOME) {
      if (e.outcome === OPEN_OUTCOME) openTasks.add(e.taskId != null ? String(e.taskId) : `row:${i}`);
      continue;
    }
    if (e.taskId != null) countedTasks.add(String(e.taskId));
    const solved = e.outcome === SOLVED_OUTCOME;
    counts.total += 1;
    if (solved) counts.solved += 1;
    bump(counts.byLevel, LEVELS.includes(e.level) ? e.level : UNKNOWN, solved);
    bump(counts.byCause, e.causeClass, solved);
  }
  for (const key of openTasks) if (!countedTasks.has(key)) counts.open += 1;
  return counts;
}

// One line for the Workers tab: solved/total overall, then each level (always shown) and unknown (when present).
function formatSolveRateLine(counts) {
  const c = counts || {};
  const total = c.total || 0;
  const solved = c.solved || 0;
  const open = c.open || 0;
  const openText = open ? `, ${open} open` : '';
  if (!total) return open ? `Developer cases: none tried yet, ${open} open` : 'Developer cases: none logged';
  const byLevel = c.byLevel || {};
  const parts = [`Developer cases ${solved}/${total} solved`];
  for (const level of LEVELS) {
    const row = byLevel[level] || { total: 0, solved: 0 };
    parts.push(`${level} ${row.solved}/${row.total}`);
  }
  const unk = byLevel[UNKNOWN];
  if (unk && unk.total) parts.push(`${UNKNOWN} ${unk.solved}/${unk.total}`);
  return parts.join(' · ') + openText;
}

// The same line over several projects: a case is logged in the pipeline folder of its task's project.
function solveRateLineFor(pipelineDirs) {
  return formatSolveRateLine(countSolves([...new Set(pipelineDirs)].flatMap((d) => readDeveloperCaseLog(d).entries)));
}

function printRows(title, rows) {
  console.log(title);
  const sorted = Object.entries(rows).sort((a, b) => b[1].total - a[1].total);
  for (const [k, r] of sorted) {
    console.log(`  ${k.padEnd(24)} ${String(r.solved).padStart(5)} solved / ${r.total} total`);
  }
}

module.exports = {
  DEVELOPER_CASES_ENV, AUDIT_FILENAME, FIELDS, LEVELS, isDeveloperCaseLogEnabled, developerCaseAuditPath,
  logDeveloperCase, logEscalationStep, escalationAuditPath, ESCALATION_AUDIT_FILENAME, readDeveloperCaseLog, countSolves, formatSolveRateLine, solveRateLineFor,
};

if (require.main === module && process.argv[2] === '--line') {
  console.log(solveRateLineFor(process.argv.slice(3)));
} else if (require.main === module) {
  const dayArg = process.argv.slice(2).find((a) => /^\d+$/.test(a));
  const days = dayArg ? Number(dayArg) : null;
  const { entries, malformed } = readDeveloperCaseLog(defaultPipelineDir(), { days });
  const counts = { ...countSolves(entries), malformed };
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(counts, null, 2));
  } else {
    console.log(formatSolveRateLine(counts));
    printRows('per level:', counts.byLevel);
    printRows('per cause:', counts.byCause);
    if (malformed) console.log(`skipped ${malformed} malformed line(s)`);
  }
}
