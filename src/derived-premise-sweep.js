'use strict';

// derived-premise-sweep.js -- a watchdog one-shot that retires derived_task findings which are deterministically dead, before a lane spends a draft
// on them (design and evidence: derived-gate.js). No model call. Two rules, both auto-retire (archive as 'abandoned', with the reason recorded):
//   raised-by-abandoned-task  the task that raised the finding (promptContext.derivedFrom.taskId) was itself retired/abandoned. States: derived
//                             (unclaimed), pending, adhoc, needs-clarification, blocked. NEVER a task a lane holds (drafting/review/approved).
//   all-cited-files-missing   every file the finding cites is missing from the working tree, origin/<main> AND (skipped when stacked) its branch.
//                             States: derived, pending, adhoc only (a task already worked may cite files legitimately gone).
// Never retires a human-prioritised task (premiumPriority / humanQueued / pinnedWorker) or an inert leftover origin record in derived/.
// A third rule, target-unreferenced (lib/inert-target.js): the finding is about a symbol the dead-code scanner lists with NO call sites. When the dead-code
// triage reached a GENUINE verdict for that symbol it auto-retires; without one the task is stamped `inertTarget` and HELD (derived/ only; capped like any hold),
// and a later scan that finds a caller releases/restores it. AGENT_MANAGER_DERIVED_INERT_TARGET=off|hold|retire (default retire).
// It also REPORTS which derived tasks are currently held by an overlapping open task (the hold itself is in task-sources.js, via derived-gate.js).
// A fourth, housekeeping step (supersedeInertLeftovers): a derived/ record whose id ALREADY exists in another state (done/, the archive, a lane, a blocked/needs-clarification/
// coordinating dir ...) is a stale copy of work that moved on -- never drafted, just clutter that looked like live backlog (2026-10-08: 144 of 146 records in TaxHarvest's
// derived/ were such copies, which made a retired area look like 23 live tasks). It is moved, stamped, to derived/_superseded/ (reversible, invisible to every scan of
// derived/), only when it is at least 10 minutes old. AGENT_MANAGER_DERIVED_LEFTOVER_CLEANUP=off disables it.
// Kill switch: AGENT_MANAGER_DERIVED_PREMISE_SWEEP=false. CLI: node derived-premise-sweep.js [--dry-run]

const fs = require('fs');
const { fetchIfDue } = require('./lib/fetch-throttle.js');
const path = require('path');
const { execFileSync } = require('child_process');
const gate = require('./derived-gate.js');
const inertTarget = require('./lib/inert-target.js');
const finishedRecords = require('./finished-records.js');
const { getRegisteredSource, resolveSourceName } = require('./task-source-registry.js');

// The facts of every record in one done folder, straight from the files (the same facts the finished-records index holds).
function readFolderFacts(dir, read) {
  const facts = [];
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return facts; }
  for (const name of names) {
    const file = path.join(dir, name);
    let task;
    try { task = read ? read(file) : JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (task && typeof task === 'object') facts.push(finishedRecords.factsOfRecord(task, name));
  }
  return facts;
}

// The facts of one done folder through finished-records.js. No index dir: the folder is read directly (nothing logged). When the index cannot open,
// one log line names the run and the folder is read directly. Any other error is rethrown unchanged.
function readDoneFacts(dir, { indexDir = null, runId = null, log = (line) => console.error(line), read = null } = {}) {
  if (!fs.existsSync(dir)) return [];
  if (!indexDir) return readFolderFacts(dir, read);
  let handle = null;
  try {
    handle = finishedRecords.openFinishedRecords({ indexDir, projects: { [dir]: dir }, runId, log, readRecord: read || undefined });
    return handle.readFactsByProject(dir);
  } catch (err) {
    if (!err || err.code !== 'FINISHED_RECORDS_OPEN') throw err;
    log(`derived-premise-sweep: finished-records index unavailable (run ${runId}); reading ${dir} directly: ${err.message}`);
    return readFolderFacts(dir, read);
  } finally {
    if (handle) handle.close();
  }
}

// Same key as lib/inert-target.js's norm().
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

// The `${symbol}|${definedIn}` set of GENUINE dead-code triage verdicts, built from done-folder facts. Same rule as inertTarget.genuineVerdictIndex:
// the source's registration (genuineVerdict.idPrefix) decides which records count, the record is not abandoned, and it carries a Strong AC verdict (genuineStrong).
function genuineVerdictFromFacts(facts) {
  const index = new Set();
  try {
    for (const f of facts) {
      if (!f.symbol || !f.definedIn || !f.genuineStrong || f.terminalDisposition === 'abandoned') continue;
      const spec = (getRegisteredSource(resolveSourceName(f)) || {}).genuineVerdict;
      if (!spec || (spec.idPrefix && !f.file.startsWith(spec.idPrefix))) continue;
      index.add(`${f.symbol}|${norm(f.definedIn)}`);
    }
  } catch { return new Set(); }
  return index;
}

const CASCADE_STATES = ['derived', 'pending', 'adhoc', 'needs-clarification', 'blocked'];
const PREMISE_STATES = ['derived', 'pending', 'adhoc'];
const FETCH_TTL_MS = 60_000;

function writeJson(p, data) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(data, null, 2)); }

// Best-effort, rate-limited: a stale origin/<main> would make a brand-new file look "missing", so refresh it first. 2026-11-03 (ADR-0024): through the shared
// per-repository throttle (src/lib/fetch-throttle.js) so this and task-log-reconcile.js share ONE full `git fetch origin` per watchdog tick instead of one each;
// it is a FULL fetch now (not main-only) because a stamp must mean "every ref is fresh". `markerPath` is kept for callers and is no longer used. `run` is injectable.
function refreshMain(repoRoot, mainBranch, markerPath, now, run) {
  try {
    const doFetch = run || (() => execFileSync('git', ['fetch', '-q', 'origin'], { cwd: repoRoot, stdio: 'ignore', timeout: 30_000 }));
    fetchIfDue(repoRoot, { run: doFetch, now });
  } catch { /* offline / no origin: the check then uses what is already fetched, and the working tree */ }
}

function retire({ queueDir, task, filePath, rule, detail, nowIso, brainDumpPath, dryRun, extra = {} }) {
  const destDir = path.join(queueDir, 'done', '_archived_no_action');
  const dest = path.join(destDir, path.basename(filePath));
  if (fs.existsSync(dest)) return false; // an archived copy already exists: leave both alone
  if (dryRun) return true;
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ stage: 'abandoned', at: nowIso, detail: `auto-retired (${rule}): ${detail}` });
  if (!task.terminalDisposition) task.terminalDisposition = 'abandoned';
  task.autoRetired = { rule, detail, at: nowIso, ...extra };
  writeJson(dest, task);
  fs.unlinkSync(filePath);
  const entryId = task.promptContext && task.promptContext.brainDumpEntryId;
  if (entryId && brainDumpPath) {
    try {
      require('./apply-group-a-brain-dump.js').closeBrainDumpEntryResolved({ brainDumpPath, brainDumpEntryId: entryId, note: `auto-retired before drafting (${rule}): ${detail}` });
    } catch { /* the entry stays as it was; the task is archived either way */ }
  }
  return true;
}

// Paired re-admission: a task retired by target-unreferenced comes back (once) to derived/ when the scanner now finds a caller for its symbol.
function readmitInertTargets({ queueDir, flags, nowIso, dryRun, indexDir = null, runId = null, log, read }) {
  const restored = [];
  const archDir = path.join(queueDir, 'done', '_archived_no_action');
  for (const fact of readDoneFacts(archDir, { indexDir, runId, log, read })) {
    const id = fact.file.slice(0, -5);
    const filePath = path.join(archDir, fact.file);
    const ar = fact.autoRetired;
    if (!ar || ar.rule !== 'target-unreferenced' || fact.inertTargetReadmitted || !ar.symbol || !ar.definedIn) continue;
    if (!inertTarget.nowReferenced(ar.symbol, ar.definedIn, flags)) continue;
    const dest = path.join(queueDir, 'derived', `${id}.json`);
    if (fs.existsSync(dest)) continue;
    if (dryRun) { restored.push(fact.id || id); continue; }
    // The index only found this record: re-read it from disk before writing it.
    const task = gate.readJson(filePath);
    if (!task || typeof task !== 'object' || !task.autoRetired || task.autoRetired.rule !== 'target-unreferenced' || task.inertTargetReadmitted) continue;
    restored.push(task.id || id);
    task.history = Array.isArray(task.history) ? task.history : [];
    task.history.push({ stage: 'readmitted', at: nowIso, detail: `restored: the dead-code scanner now finds a caller for ${ar.symbol} (${ar.definedIn}), so the finding is no longer about unreachable code` });
    delete task.autoRetired;
    delete task.terminalDisposition;
    task.inertTargetReadmitted = true;
    writeJson(dest, task);
    fs.unlinkSync(filePath);
  }
  return restored;
}

// existsOnDisk / existsAtRef / fetch are injectable so the tests need no real repo or network.
const LEFTOVER_MIN_AGE_MS = 10 * 60 * 1000;
const LEFTOVER_LOCATIONS = ['adhoc', 'pending', 'review', 'approved', 'awaiting-confirm', 'blocked', 'needs-clarification', 'coordinating', 'done', 'done/_archived_no_action'];
const leftoverCleanupEnabled = () => String(process.env.AGENT_MANAGER_DERIVED_LEFTOVER_CLEANUP || '').trim().toLowerCase() !== 'off';

// Where else a derived/ record's id lives (first match), or null. A drafting lane counts too.
function whereElse(queueDir, id) {
  for (const loc of LEFTOVER_LOCATIONS) if (fs.existsSync(path.join(queueDir, ...loc.split('/'), `${id}.json`))) return loc;
  try {
    for (const lane of fs.readdirSync(path.join(queueDir, 'drafting'))) if (fs.existsSync(path.join(queueDir, 'drafting', lane, `${id}.json`))) return `drafting/${lane}`;
  } catch { /* no drafting dir */ }
  return null;
}

// Moves each stale derived/ copy to derived/_superseded/<id>.json with a `supersededBy` stamp and a history event. Never overwrites an existing superseded copy;
// never touches a record younger than LEFTOVER_MIN_AGE_MS (a promotion that copies before it deletes must not race this). Returns [{ id, where }].
function supersedeInertLeftovers({ queueDir, nowMs, nowIso, dryRun }) {
  const moved = [];
  if (!leftoverCleanupEnabled()) return moved;
  const dir = path.join(queueDir, 'derived');
  for (const id of gate.names(dir)) {
    const filePath = path.join(dir, `${id}.json`);
    let mtime = 0;
    try { mtime = fs.statSync(filePath).mtimeMs; } catch { continue; }
    if (nowMs - mtime < LEFTOVER_MIN_AGE_MS) continue;
    const where = whereElse(queueDir, id);
    if (!where) continue;
    const dest = path.join(dir, '_superseded', `${id}.json`);
    if (fs.existsSync(dest)) continue;
    moved.push({ id, where });
    if (dryRun) continue;
    const task = gate.readJson(filePath);
    if (!task || typeof task !== 'object') { moved.pop(); continue; }
    task.history = Array.isArray(task.history) ? task.history : [];
    task.history.push({ stage: 'superseded', at: nowIso, detail: `inert leftover: this id already exists in ${where}/, so this derived/ copy was moved aside (restore by moving it back)` });
    task.supersededBy = { state: where, at: nowIso };
    writeJson(dest, task);
    fs.unlinkSync(filePath);
  }
  return moved;
}

function sweepDerivedPremise({ pipelineDir, repoRoot, mainBranch = 'main', extraRoots = [], brainDumpPath = null, now = Date.now(), dryRun = false, existsOnDisk, existsAtRef, fetch = true, indexDir = null, runId = `derived-premise-${now}`, log = (line) => console.error(line), read } = {}) {
  const summary = { checked: 0, archived: [], held: [], skipped: 0, inertHeld: [], inertReleased: [], inertReadmitted: [], leftoversSuperseded: [] };
  if (!gate.sweepEnabled() || !pipelineDir) return summary;
  const queueDir = path.join(pipelineDir, 'queue');
  const nowIso = new Date(now).toISOString();
  if (fetch && repoRoot) refreshMain(repoRoot, mainBranch, path.join(queueDir, '.derived-premise-fetch'), now);
  summary.leftoversSuperseded = supersedeInertLeftovers({ queueDir, nowMs: now, nowIso, dryRun });
  const elsewhere = gate.otherIds(queueDir);
  const index = gate.openTaskIndex(pipelineDir);
  const inertMode = inertTarget.inertTargetMode();
  const flags = inertMode === 'off' ? [] : inertTarget.readFlags(pipelineDir);
  const genuine = inertMode === 'retire' ? genuineVerdictFromFacts(readDoneFacts(path.join(queueDir, 'done'), { indexDir, runId, log, read })) : null;
  if (inertMode !== 'off' && flags.length) summary.inertReadmitted = readmitInertTargets({ queueDir, flags, nowIso, dryRun, indexDir, runId, log, read });

  for (const state of CASCADE_STATES) {
    const dir = path.join(queueDir, state);
    for (const id of gate.names(dir)) {
      const filePath = path.join(dir, `${id}.json`);
      const task = gate.readJson(filePath);
      if (!task || typeof task !== 'object' || task.source !== 'derived_task') continue;
      if (state === 'derived' && elsewhere.has(id)) { summary.skipped += 1; continue; } // inert leftover origin record
      if (task.premiumPriority || task.humanQueued || task.pinnedWorker) { summary.skipped += 1; continue; }
      summary.checked += 1;

      const raiser = gate.raisedByAbandoned(task, pipelineDir);
      if (raiser) {
        if (retire({ queueDir, task, filePath, rule: 'raised-by-abandoned-task', detail: `it was raised while working ${raiser}, which was abandoned`, nowIso, brainDumpPath, dryRun })) {
          summary.archived.push({ id: task.id || id, rule: 'raised-by-abandoned-task', from: state });
        }
        continue;
      }
      if (PREMISE_STATES.includes(state) && !(task.stacked && task.stacked.branch)) {
        const p = gate.premiseGone(task, { repoRoot, mainBranch, extraRoots, existsOnDisk, existsAtRef });
        if (p.gone) {
          if (retire({ queueDir, task, filePath, rule: 'all-cited-files-missing', detail: p.evidence[0], nowIso, brainDumpPath, dryRun })) {
            summary.archived.push({ id: task.id || id, rule: 'all-cited-files-missing', from: state });
          }
          continue;
        }
      }
      if (inertMode !== 'off' && PREMISE_STATES.includes(state) && !(task.stacked && task.stacked.branch)) {
        const target = inertTarget.findInertTarget(task, flags, gate.citedPaths(task));
        if (target) {
          if (inertMode === 'retire' && inertTarget.hasGenuineVerdict(genuine, target)) {
            const detail = `its target ${target.symbol} (${target.definedIn}) has no call sites per the dead-code scanner and the dead-code triage judged it GENUINE dead code`;
            if (retire({ queueDir, task, filePath, rule: 'target-unreferenced', detail, nowIso, brainDumpPath, dryRun, extra: { symbol: target.symbol, definedIn: target.definedIn } })) {
              summary.archived.push({ id: task.id || id, rule: 'target-unreferenced', from: state });
            }
            continue;
          }
          if (!task.inertTarget) {
            summary.inertHeld.push({ id: task.id || id, symbol: target.symbol, from: state });
            if (!dryRun) {
              task.inertTarget = { symbol: target.symbol, definedIn: target.definedIn, at: nowIso, held: state === 'derived' };
              task.history = Array.isArray(task.history) ? task.history : [];
              task.history.push({ stage: 'advisory', at: nowIso, detail: `target ${target.symbol} (${target.definedIn}) has no call sites per the dead-code scanner; ${state === 'derived' ? 'held back from drafting (capped) ' : ''}no GENUINE triage verdict yet, so not retired` });
              writeJson(filePath, task);
            }
          }
        } else if (task.inertTarget && inertTarget.nowReferenced(task.inertTarget.symbol, task.inertTarget.definedIn, flags)) {
          summary.inertReleased.push({ id: task.id || id, symbol: task.inertTarget.symbol });
          if (!dryRun) {
            task.history = Array.isArray(task.history) ? task.history : [];
            task.history.push({ stage: 'advisory', at: nowIso, detail: `released: the dead-code scanner now finds a caller for ${task.inertTarget.symbol}` });
            delete task.inertTarget;
            writeJson(filePath, task);
          }
        }
      }
      if (state === 'derived') {
        const h = gate.isHeld(task, index, { now });
        if (h.held) summary.held.push({ id: task.id || id, by: h.by });
      }
    }
  }
  return summary;
}

module.exports = { sweepDerivedPremise, supersedeInertLeftovers, readmitInertTargets, refreshMain, CASCADE_STATES, PREMISE_STATES };

if (require.main === module) {
  const { getConfig } = require('./config.js');
  const { detectDefaultBranch } = require('./git-runner.js');
  const cfg = getConfig();
  const dryRun = process.argv.includes('--dry-run');
  const s = sweepDerivedPremise({
    pipelineDir: cfg.pipelineDir, repoRoot: cfg.repoRoot, mainBranch: detectDefaultBranch(cfg.repoRoot),
    extraRoots: cfg.grepAllowedDirs || [], brainDumpPath: cfg.brainDumpPath, dryRun, indexDir: cfg.doneRecordIndexDir,
  });
  const arch = s.archived.map((a) => `${a.id}<-${a.rule}`).join(', ');
  const inert = `inert(held=${s.inertHeld.length} released=${s.inertReleased.length} readmitted=${s.inertReadmitted.length})`;
  process.stdout.write(`checked=${s.checked} ${inert} leftovers=${s.leftoversSuperseded.length} archived=${s.archived.length}${arch ? ` [${arch}]` : ''} held=${s.held.length}${s.held.length ? ` [${s.held.map((h) => `${h.id}<-${h.by.join('+')}`).join(', ')}]` : ''} skipped=${s.skipped}${dryRun ? ' (dry run)' : ''}\n`);
}
