'use strict';

// The CRITICAL state: one task or one feature that every lane offers itself before anything else (feature 'critical-state-...', FF-1 and FF-2).
// Owner, 2026-12-01: "Critical state is meant to be fill the Gap that premium tasks filled except that only one task/ feature can be critical at a
// time. It is a higher priority than premium and cannot be queued in sequence."
//
// One slot, one file: <shared instances dir>/critical-state.json = { type: 'task' | 'feature', id, setAt, setBy }. It lives next to the feature rank
// map (not in one project's pipeline dir) because the slot is global: lanes claim across projects and there is exactly one critical thing.
//   - set while the slot is taken is REFUSED with a reason naming the current holder: there is no waiting list. Clear first, then set.
//   - a critical TASK covers that task and, when it was split, the pieces of its hub. A critical FEATURE covers every task whose feature slug is
//     that slug (a hub piece takes its hub's slug: feature-rank.js resolveFeatureSlug).
//   - it is a CLAIM ORDER rule only (compareCritical: critical before premium and before feature rank, in both claim paths). It does not switch a
//     lane on, change a model, or override a lane switch, a lane's allowlist, the cloud pass cap, review, apply or the merge checks.
//   - no timer. A critical task clears itself when it is finished: the claim tick that reads the slot looks for the task in queue/done (merged or
//     archived there) and clears it (clearIfTaskFinished). A critical feature is cleared by hand or by Feature Forge when the feature is Done.
//
// CLI: node src/critical-state.js status | set-task <task id> [--by who] | set-feature <slug> [--by who] | clear [--by who]
//      Each prints one JSON object; set exits 3 when refused.

const fs = require('fs');
const path = require('path');
const { sharedInstancesDir } = require('./instances-dir.js');
const { hubIdForTask } = require('./hub-priority.js');
const { resolveFeatureSlug } = require('./feature-rank.js');
const ledger = require('./critical-state-ledger.js');

// Best-effort ledger write: a failed append is counted and never blocks a set or a clear.
let ledgerErrors = 0;
function logLedger(pipelineDir, entry) {
  try { ledger.appendLedger(pipelineDir, entry); } catch { ledgerErrors += 1; }
}
const ledgerErrorCount = () => ledgerErrors;
const _resetLedgerErrorCount = () => { ledgerErrors = 0; };

const FILE_NAME = 'critical-state.json';
const AUDIT_FILE = 'critical-claim-audit.log';
const TYPES = ['task', 'feature'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,299}$/;

const statePath = (pipelineDir) => path.join(sharedInstancesDir(pipelineDir || process.cwd()), FILE_NAME);

// -> the slot { type, id, setAt, setBy }, or null when nothing is critical (no file, an unreadable file, or a file that is not a valid slot).
function readCritical(pipelineDir) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(pipelineDir), 'utf8'));
    if (s && TYPES.includes(s.type) && typeof s.id === 'string' && ID_RE.test(s.id)) return { type: s.type, id: s.id, setAt: s.setAt || null, setBy: s.setBy || null };
  } catch { /* nothing critical */ }
  return null;
}

function describe(state) {
  return `${state.type} ${state.id} (set ${state.setAt || 'at an unknown time'}${state.setBy ? ` by ${state.setBy}` : ''})`;
}

// Set the slot. -> { ok: true, state } or { ok: false, refused: true|false, error }. Refused when another task or feature holds the slot;
// setting the SAME thing again is ok and changes nothing.
function setCritical({ type, id, setBy }, pipelineDir, now = new Date()) {
  if (!TYPES.includes(type)) return { ok: false, refused: false, error: `critical: type must be task or feature` };
  const clean = String(id || '').trim();
  if (!ID_RE.test(clean)) return { ok: false, refused: false, error: `critical: ${type === 'task' ? 'a task id' : 'a feature slug'} is needed (letters, digits, dots, dashes, underscores)` };
  const current = readCritical(pipelineDir);
  if (current && current.type === type && current.id === clean) return { ok: true, state: current, unchanged: true };
  if (current) logLedger(pipelineDir, { outcome: 'refused', type, id: clean, by: setBy ? String(setBy).slice(0, 80) : null, heldBy: describe(current) });
  if (current) return { ok: false, refused: true, current, error: `refused: ${describe(current)} is critical. Only one task or feature can be critical at a time; clear it first.` };
  const state = { type, id: clean, setAt: now.toISOString(), setBy: setBy ? String(setBy).slice(0, 80) : null };
  const file = statePath(pipelineDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  fs.renameSync(tmp, file);
  logLedger(pipelineDir, { outcome: 'set', type, id: clean, by: state.setBy });
  return { ok: true, state };
}

// Clear the slot. -> { ok: true, cleared: the old slot or null }.
function clearCritical(pipelineDir, { by = null, reason = null } = {}) {
  const current = readCritical(pipelineDir);
  if (current) logLedger(pipelineDir, { outcome: 'clear', type: current.type, id: current.id, setAt: current.setAt, setBy: current.setBy, by: by ? String(by).slice(0, 80) : null, reason });
  try { fs.unlinkSync(statePath(pipelineDir)); } catch { /* already clear */ }
  return { ok: true, cleared: current };
}

// Is this task covered by the slot? `ctx` = { pipelineDir (the queue the task sits in), cache (hub id -> slug) } for the feature lookup.
function isCritical(task, state, ctx = {}) {
  if (!state || !task || typeof task !== 'object') return false;
  if (state.type === 'task') return task.id === state.id || hubIdForTask(task) === state.id;
  const slug = ctx.pipelineDir ? resolveFeatureSlug(ctx.pipelineDir, task, ctx.cache) : (typeof task.featureSlug === 'string' ? task.featureSlug.trim() : null);
  return !!slug && slug === state.id;
}

// Sort helper for both claim paths: a critical row goes first; 0 means "no difference, use your own order".
function compareCritical(aCritical, bCritical) {
  return aCritical === bCritical ? 0 : (aCritical ? -1 : 1);
}

// A critical TASK that is finished (its record is in queue/done of this pipeline, merged or archived there) frees the slot. Returns true when it
// cleared. Called from the claim tick with the pipeline being claimed from; a task that lives in another project is cleared by that project's tick.
function clearIfTaskFinished(state, queuePipelineDir, statePipelineDir) {
  if (!state || state.type !== 'task' || !queuePipelineDir) return false;
  const done = path.join(queuePipelineDir, 'queue', 'done');
  const name = `${state.id}.json`;
  let finished = fs.existsSync(path.join(done, name));
  if (!finished) {
    try { finished = fs.readdirSync(done, { withFileTypes: true }).some((d) => d.isDirectory() && d.name.startsWith('_') && fs.existsSync(path.join(done, d.name, name))); } catch { finished = false; }
  }
  if (!finished) return false;
  clearCritical(statePipelineDir, { by: 'self-clear', reason: 'task in queue/done' });
  return true;
}

// One line in critical-claim-audit.log when a lane's claim list is headed by critical work; the same task and lane as the last line is not written
// again. Best-effort: never affects claiming.
function recordCriticalAudit(instancesDir, entry) {
  try {
    const file = path.join(instancesDir, AUDIT_FILE);
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      if (last.taskId === entry.taskId && last.lane === entry.lane && last.critical === entry.critical) return;
    } catch { /* no log yet */ }
    fs.mkdirSync(instancesDir, { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch { /* best-effort */ }
}

function cli(argv, { out = (s) => process.stdout.write(s), pipelineDir, now = () => new Date() } = {}) {
  const [cmd, arg] = argv;
  const byIdx = argv.indexOf('--by');
  const setBy = byIdx >= 0 ? argv[byIdx + 1] : undefined;
  const print = (o) => out(`${JSON.stringify(o)}\n`);
  if (cmd === 'status') { const critical = readCritical(pipelineDir); print(critical ? { ok: true, critical } : { ok: true, critical: null, lastClear: ledger.readLastClear(pipelineDir) || 'cleared outside the app (no ledger entry)' }); return 0; }
  if (cmd === 'clear') { print(clearCritical(pipelineDir, { by: setBy || null, reason: 'cli clear' })); return 0; }
  if (cmd === 'set-task' || cmd === 'set-feature') {
    const r = setCritical({ type: cmd === 'set-task' ? 'task' : 'feature', id: arg, setBy }, pipelineDir, now());
    print(r);
    return r.ok ? 0 : (r.refused ? 3 : 2);
  }
  print({ ok: false, error: 'usage: critical-state.js status | set-task <task id> [--by who] | set-feature <slug> [--by who] | clear' });
  return 2;
}

module.exports = { ledgerErrorCount, _resetLedgerErrorCount, readCritical, setCritical, clearCritical, isCritical, compareCritical, clearIfTaskFinished, recordCriticalAudit, cli, FILE_NAME, AUDIT_FILE, _statePath: statePath };

if (require.main === module) process.exit(cli(process.argv.slice(2), { pipelineDir: process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT }));
