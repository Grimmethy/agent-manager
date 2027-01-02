'use strict';

// branch-defect-readmit-sweep.js -- a watchdog one-shot that sends a single-task agent/* branch back for ONE redraft when a current chat, manual or
// worker needs-work verdict names defects in it.
//
// Why (2026-10-24): 86 of the 87 branches in the Unmerged Branches list were needs-work, 82 of them from chat/manual verification, and for 61 the
// pipeline's own task had already finished as done: review and apply approved changes that a second look found defective. A chat/manual needs-work
// verdict is stamped onto the owning task as promptContext.priorVerdict (python/dashboard/branch_verdicts.py apply_prior_verdict) and the redraft
// prompt reads it (lib/prompt-blocks.js priorVerdictBlock), but nothing requeued the task, so the branch sat until a human filed a replacement.
// 2026-11-02: the branch verifier worker (agent-manager-pipeline-ops, verdict source 'worker') now records most verdicts and apply_prior_verdict stamps
// them the same way, so its needs-work verdicts count here too (25 Needs-Work cards sat on the board with this sweep ignoring 7 of them).
// branch-conflict-readmit-sweep.js is the paired re-admission for main conflicts; this is the one for defects. It reuses that module's eligibility
// rules and requeues through the same code path (chat-task-requeue.js requeueBlockedTask: it deletes the superseded branch, records the removal and
// marks the old attempt abandoned).
//
// Scope, deliberately narrow (the same limits as the conflict sweep, except for human-prioritised tasks, see below):
//   - only a task in done/ with terminalDisposition 'pending-merge' whose latest `applied` event names an agent/* branch that still exists on origin
//     and is ahead of <main>; never a hub child or stacked task, never a pinned task, never a branch with a live sibling on it. A human-queued or
//     premium task IS eligible (owner decision 2026-10-30: the trigger here is a human verdict) and is requeued with its priority kept;
//   - only a verdict that is current: priorVerdict.verdict 'needs-work', source 'chat', 'manual' or 'worker', not kind 'main-moved', and priorVerdict.sha equal
//     to the branch's CURRENT origin head. A verdict for an older commit is stale (the branch moved) and is ignored;
//   - the same verdict on the same head must be seen on two runs at least SETTLE_MS apart (a merge, apply or re-verification may be in flight);
//   - ONE redraft per task. The count is the number of 'defect-readmit' events in the task's history, NOT a field on priorVerdict: a later chat
//     verdict replaces priorVerdict wholesale and would reset a counter kept there, and requeueBlockedTask carries history over. A task that was
//     already re-admitted once and is needs-work again is left in place and reported as `exhausted`.
//
// AGENT_MANAGER_DEFECT_READMIT=off|dry-run|on (default dry-run: records what it saw in the state file and the summary, changes no task and no branch).
//
// ADR-0024 (queue-events journal, HUB0330): the sweep no longer lists and parses all of queue/done on every watchdog tick. It drains the journal and examines only the tasks a
// `verdict_recorded` event names (branch agent/<id> -> done/<id>.json) plus the tasks whose first sighting is still awaiting its second look (the SETTLE rule below needs
// no new event). The FULL scan (the old behaviour) runs on the first run and every AGENT_MANAGER_EVENTS_RECONCILE_SECS (default 1800); a defect verdict that reconcile scan newly
// observes and no event named is counted with recordCorrection (a producer forgot to emit; the first run is the catch-up and counts nothing). An idle run makes no git call, no fetch and no directory listing. The dashboard stamps priorVerdict on the
// task just AFTER it records the verdict, so an event younger than STAMP_GRACE_MS whose task has no defect verdict yet keeps the journal position where it is and is read again.
// AGENT_MANAGER_QUEUE_EVENTS=off restores the old full scan on every run exactly.
// CLI: node branch-defect-readmit-sweep.js [--dry-run]

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { liveSiblingsOnBranch, buildQueueSnapshot } = require('./lib/shared-branch.js');
const queueEvents = require('./queue-events.js');
const { requeueBlockedTask } = require('./chat-task-requeue.js');
const { appliedBranch, eligibleTask, SETTLE_MS } = require('./branch-conflict-readmit-sweep.js');

const MAX_READMITS = 1;
const REASON_CHARS = 160;
const STATE_FILE = 'branch-defect-readmit-state.json';
const READMIT_STAGE = 'defect-readmit';
const CONSUMER = 'defect-readmit';
const STAMP_GRACE_MS = 2 * 60 * 1000;
const journalOn = (env) => String(env.AGENT_MANAGER_QUEUE_EVENTS || 'on').toLowerCase() !== 'off';
function reconcileMs(env) {
  const n = Number(env.AGENT_MANAGER_EVENTS_RECONCILE_SECS);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : 30 * 60 * 1000;
}
const scanStatePath = (pipelineDir) => path.join(pipelineDir, 'queue-events', 'defect-readmit.scan.json');
const taskIdOfBranch = (branch) => String(branch || '').replace(/^agent\//, '');

function mode() {
  const v = String(process.env.AGENT_MANAGER_DEFECT_READMIT || 'dry-run').toLowerCase();
  return v === 'off' || v === 'false' || v === '0' ? 'off' : v === 'on' || v === 'true' || v === '1' ? 'on' : 'dry-run';
}

function readJson(p, fsImpl = fs) { try { return JSON.parse(fsImpl.readFileSync(p, 'utf8')); } catch { return null; } }
// Writes only when the content differs from what is there (a tick that decided nothing new must not rewrite the state file every minute).
function writeJsonIfChanged(p, data, before) {
  if (JSON.stringify(before) === JSON.stringify(data)) return;
  writeJson(p, data);
}

function writeJson(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, p);
}

function defaultGit(repoRoot, args) {
  try {
    return { code: 0, out: execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }) };
  } catch (e) {
    return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || ''), err: String(e.stderr || '') };
  }
}

// The task's priorVerdict when it is a defect verdict from a person or the verifier worker (chat/manual/worker), else null.
function defectVerdict(task) {
  const pv = task && task.promptContext && typeof task.promptContext === 'object' ? task.promptContext.priorVerdict : null;
  if (!pv || typeof pv !== 'object' || pv.verdict !== 'needs-work' || pv.kind === 'main-moved') return null;
  if (pv.source !== 'chat' && pv.source !== 'manual' && pv.source !== 'worker') return null;
  if (typeof pv.sha !== 'string' || !pv.sha) return null;
  return Array.isArray(pv.reasons) && pv.reasons.some((r) => typeof r === 'string' && r.trim()) ? pv : null;
}

// The dashboard stamps a needs-work verdict onto the owning task only when the verdict is newly written AND the task file is already in done/ (python/dashboard/branch_verdicts.py
// write_task_log). The verifier worker's verdict arrives seconds after the apply, before the record reaches done/, and the same verdict is never re-posted, so the stamp is lost and the task
// looked clean for ever (2026-11-07: six questforge branches sat 19-87 h "delegated to this sweep", which never saw them). The verdict itself is in queue/branch-verdicts.json, keyed by branch
// and head sha: when the task has no usable stamp, the verdict recorded for the branch's CURRENT head is used, under the same rules as a stamped one (needs-work from chat, manual or worker,
// not main-moved, at least one reason), and is stamped onto the task when the task is requeued so the redraft prompt carries the reviewer's reasons.
const STORE_FILE = 'branch-verdicts.json';
const DEFECT_SOURCES = ['chat', 'manual', 'worker'];
function storeDefectVerdict(store, branch, sha) {
  const x = store && typeof store === 'object' && store[branch] && typeof store[branch] === 'object' ? store[branch][sha] : null;
  if (!x || typeof x !== 'object' || x.verdict !== 'needs-work' || x.kind === 'main-moved' || !DEFECT_SOURCES.includes(x.source)) return null;
  const reasons = (Array.isArray(x.reasons) ? x.reasons : []).filter((r) => typeof r === 'string' && r.trim()).slice(0, 8).map((r) => r.slice(0, 1500));
  if (!reasons.length) return null;
  return { verdict: 'needs-work', reasons, sha, at: String(x.verifiedAt || x.at || ''), source: x.source, branch };
}
// Does the store hold a defect verdict from an accepted source for this branch at any head? (A cheap local filter before git is asked for the head.)
const storeMentionsDefect = (store, branch) => !!store && typeof store === 'object' && !!store[branch] && typeof store[branch] === 'object'
  && Object.values(store[branch]).some((x) => x && x.verdict === 'needs-work' && x.kind !== 'main-moved' && DEFECT_SOURCES.includes(x.source));

// A verdict of the branch verifier whose every reason is a failing NAMED CHECK and no failing test: 'N touched test(s) fail on the branch and not on origin/<main>: check: size-ratchet'.
// Such a verdict judges the branch against a rule, and the rule can change. 2026-11-30: the size check stopped failing branches (owner decision: over the cap never blocks a
// change), but 79 branches still carried a needs-work verdict from before; this sweep requeued two reviewed tasks for it and their branches were deleted, although the change
// itself had no defect. So a check-only verdict recorded BEFORE the checks' own code last changed on main is not acted on: the verifier reads the branch again when main moves, and
// its fresh verdict (if the check still fails) is acted on as usual.
const CHECK_ONLY_RE = /fail on the branch and not on origin\/[^:\s]+:\s*(.+)$/;
function checkOnlyVerdict(pv) {
  if (!pv || pv.source !== 'worker') return false;
  const reasons = (Array.isArray(pv.reasons) ? pv.reasons : []).filter((r) => typeof r === 'string' && r.trim());
  if (!reasons.length) return false;
  return reasons.every((r) => {
    const m = CHECK_ONLY_RE.exec(r.trim());
    if (!m) return false;
    const items = m[1].split(',').map((x) => x.trim()).filter(Boolean);
    return items.length > 0 && items.every((x) => /^check: \S/.test(x));
  });
}
// The commit time (ms) of the newest commit on main that touched where the named checks live: package.json (their commands) and scripts/ (their code). Null when unreadable,
// and then the verdict is acted on as before.
const CHECK_PATHS = ['package.json', 'scripts'];
function checksChangedAtMs(git, repoRoot, mainBranch) {
  try {
    const r = git(repoRoot, ['log', '-1', '--format=%ct', `origin/${mainBranch}`, '--', ...CHECK_PATHS]);
    const secs = r && r.code === 0 ? Number(String(r.out).trim()) : NaN;
    return Number.isFinite(secs) && secs > 0 ? secs * 1000 : null;
  } catch { return null; }
}

// What the pre-pass keeps of a candidate: the ids, the branch and the verdict fields the loop reads before it decides. The whole record is not kept (it can be large and holds
// the history); requeue re-reads it from filePath and re-checks it first.
function slimCandidate(name, filePath, task, pv, branch) {
  return { name, filePath, id: task.id, branch, readmits: countReadmits(task), pv: pv ? { verdict: pv.verdict, kind: pv.kind, source: pv.source, sha: pv.sha, at: pv.at, reasons: pv.reasons } : null };
}
// Do two resolved verdicts say the same thing? The requeue re-check compares what it re-read with the verdict the pre-pass decided on.
const sameVerdict = (a, b) => !!a && !!b && a.verdict === b.verdict && a.kind === b.kind && a.source === b.source && a.sha === b.sha && a.at === b.at;
// Repair tasks that are still open hold their original: a needs-work original linked to one by a repaired-by link is not requeued, because requeueing deletes the branch the repair adds its commit to. Archived or finished-without-merge repairs do not hold.
const OPEN_REPAIR_STATUSES = new Set(['adhoc', 'pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'coordinating']);
const REPAIR_DIRS = new Set([...OPEN_REPAIR_STATUSES, 'awaiting-confirm', 'done']);
const HELD_STAGE = 'defect-readmit-held';
// { id, status } of the repair task named by a repaired-by link on the original, or null when there is no such link. status is null when the repair cannot be read;
// the caller then holds the original (a link that cannot be followed must not release the branch).
function linkedRepairOf(pipelineDir, task, fsImpl = fs) {
  const links = (Array.isArray(task.links) ? task.links : []).filter((l) => l && l.kind === 'repaired-by' && typeof l.taskId === 'string' && l.taskId);
  const repairs = links.map((l) => repairStatus(pipelineDir, l.taskId, fsImpl));
  // A task can have been repaired several times: any repair that is open (or cannot be read) holds the original, not only the first one listed.
  return repairs.find((r) => r.status === null || OPEN_REPAIR_STATUSES.has(r.status)) || repairs[0] || null;
}
function repairStatus(pipelineDir, id, fsImpl) {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return { id, status: null };
  const queueDir = path.join(pipelineDir, 'queue');
  const dirs = [];
  try {
    for (const f of fsImpl.readdirSync(queueDir)) {
      if (!REPAIR_DIRS.has(f)) continue;   // worklogs/ and node-packages/ hold files with the task's name that are not its record
      dirs.push(path.join(queueDir, f));
      if (f === 'drafting') { try { for (const lane of fsImpl.readdirSync(path.join(queueDir, f))) dirs.push(path.join(queueDir, f, lane)); } catch { /* no lane folders */ } }   // a claimed task sits in its lane's folder
      if (f === 'done') { try { for (const m of fsImpl.readdirSync(path.join(queueDir, 'done', '_archived'))) dirs.push(path.join(queueDir, 'done', '_archived', m)); } catch { /* none archived */ } }
    }
  } catch { /* no queue folder */ }
  for (const d of dirs) {
    const rec = readJson(path.join(d, `${id}.json`), fsImpl);
    if (rec && typeof rec === 'object') return { id, status: rec.status || null };
  }
  return { id, status: null };
}
// How many times this task was already sent back by this sweep.
function countReadmits(task) {
  return (Array.isArray(task && task.history) ? task.history : []).filter((e) => e && e.stage === READMIT_STAGE).length;
}

// { pipelineDir, repoRoot, mainBranch?, now?, dryRun?, git?, requeue?, fetch?, modeOverride? } -> Promise<summary>
async function sweepBranchDefects({
  pipelineDir, repoRoot, mainBranch = 'main', now = Date.now(), dryRun = false,
  git = defaultGit, requeue = requeueBlockedTask, fetch = true, modeOverride = null, env = process.env, fsImpl = fs,
} = {}) {
  const summary = { mode: modeOverride || mode(), checked: 0, observed: [], settling: [], stale: [], recheck: [], held: [], requeued: [], exhausted: [], fromStore: [], skipped: { gone: 0, unreadable: 0, changed: 0 }, errors: 0, journal: { events: journalOn(env), fullScan: false, eventRun: false, idle: false, corrections: 0 } };
  if (summary.mode === 'off' || !pipelineDir || !repoRoot) return summary;
  const live = summary.mode === 'on' && !dryRun;
  const queueDir = path.join(pipelineDir, 'queue');
  const nowIso = new Date(now).toISOString();

  const statePath = path.join(queueDir, STATE_FILE);
  const prevState = readJson(statePath, fsImpl);
  const state = prevState || {};

  const doneDir = path.join(queueDir, 'done');
  const listDone = () => { try { return fsImpl.readdirSync(doneDir).filter((f) => f.endsWith('.json')); } catch { return []; } };

  // ---- which done/ files to examine this run ----
  let names;
  const nextState = {};                                    // rebuilt every run, as before: every pending sighting is examined each run, so none needs carrying over
  let drained = null;
  let fullScan = true;
  let reconcile = false;
  const announced = new Set();
  const eventAt = new Map();
  if (!summary.journal.events) {
    names = listDone();
  } else {
    drained = queueEvents.drain(pipelineDir, CONSUMER, { fs: fsImpl });
    let scan = null;
    try { scan = JSON.parse(fsImpl.readFileSync(scanStatePath(pipelineDir), 'utf8')); } catch { scan = null; }
    fullScan = !scan || !Number.isFinite(scan.at) || now - scan.at >= reconcileMs(env);
    reconcile = fullScan && !!scan;
    for (const e of drained.events) {
      if (e.type !== 'verdict_recorded' || !e.branch) continue;
      if (e.refused === true) continue;                    // a verdict the writer refused (decideVerdictWrite): nothing was written, so nothing to re-admit
      const id = taskIdOfBranch(e.branch);
      announced.add(id);
      eventAt.set(id, e.at);
    }
    if (fullScan) {
      names = listDone();
    } else {
      const pending = new Set(Object.values(state).map((x) => x && x.taskId).filter(Boolean));
      const wanted = new Set([...announced, ...pending]);
      names = [...wanted].map((id) => `${id}.json`).filter((n) => fsImpl.existsSync(path.join(doneDir, n)));
    }
    summary.journal.fullScan = fullScan;
    summary.journal.eventRun = !fullScan && names.length > 0;
    if (!fullScan && !names.length) {
      summary.journal.idle = drained.events.length === 0;
      drained.commit();                                    // events that name no examinable task are consumed; nothing else to do, no fetch, no git
      return summary;
    }
  }

  let superseded = 0;
  let holdCommit = false;
  let snapshot = null;
  const getSnapshot = () => (snapshot || (snapshot = buildQueueSnapshot(pipelineDir)));
  const missedEvents = [];                                // verdicts the reconcile scan newly found that no event announced

  // Journal bookkeeping, shared by BOTH exits (the no-candidate early return below and the end of the run): count what the scan found unannounced, consume the drained events and stamp
  // the scan. Skipping it on the early return would leave the events pending forever and re-run the full scan every minute.
  const finishJournal = () => {
    if (drained) {
      if (missedEvents.length) {
        try { queueEvents.recordCorrection(pipelineDir, CONSUMER, missedEvents.length, { fs: fsImpl }); summary.journal.corrections = missedEvents.length; } catch { /* the counter is best effort */ }
      }
      if (summary.errors === 0 && !holdCommit) {              // unfinished work (an error, an unstamped fresh verdict) keeps the events and the scan pending
        drained.commit();
        if (fullScan) {
          try { fsImpl.mkdirSync(path.dirname(scanStatePath(pipelineDir)), { recursive: true }); fsImpl.writeFileSync(scanStatePath(pipelineDir), JSON.stringify({ at: now })); } catch { /* best effort */ }
        }
      }
    }
  };

  // Pre-pass (2026-11-03, pool rescan): the cheap local filters first, one read per task. The slow `git fetch` is only worth paying for when a task is left that git has to
  // answer for; with 41 pool projects and no candidate in most of them, a fetch before the filters cost a fetch per project per tick for nothing.
  const store = readJson(path.join(queueDir, STORE_FILE), fsImpl) || {};
  const candidates = [];
  for (const name of names) {
    const filePath = path.join(doneDir, name);
    const task = readJson(filePath, fsImpl);
    if (!eligibleTask(task, { allowHumanPrioritised: true })) continue;   // the trigger is a human verdict (defectVerdict below)
    const pv = defectVerdict(task);
    if (!pv) {
      const branchOfTask = appliedBranch(task);
      if (branchOfTask && storeMentionsDefect(store, branchOfTask)) { candidates.push(slimCandidate(name, filePath, task, null, branchOfTask)); continue; }   // the stamp was lost: the store has the verdict
      const at = eventAt.get(name.replace(/\.json$/, ''));
      if (at && now - Date.parse(at) < STAMP_GRACE_MS) holdCommit = true;   // the dashboard stamps priorVerdict just after it records the verdict: read this event again
      continue;
    }
    const branch = appliedBranch(task);
    if (!branch) continue;
    candidates.push(slimCandidate(name, filePath, task, pv, branch));
  }
  if (!candidates.length) {
    if (Object.keys(state).length) writeJson(statePath, nextState);    // an empty state stays as it is: no write when nothing would change
    finishJournal();
    return summary;
  }
  if (fetch) git(repoRoot, ['fetch', '-q', 'origin']);

  let checksChangedAt;   // when the named checks' own code last changed on main (ms); read once per run, only when a check-only verdict is met
  for (const { name, filePath, id, branch, readmits, pv: stamped } of candidates) {
    let pv = stamped;
    try {
      const head = git(repoRoot, ['rev-parse', '--verify', `origin/${branch}`]);
      if (head.code !== 0) continue;                       // branch gone: reconcile's business, not ours
      const sha = String(head.out).trim();
      const ahead = git(repoRoot, ['rev-list', '--count', `origin/${mainBranch}..origin/${branch}`]);
      if (ahead.code !== 0 || !(parseInt(ahead.out, 10) > 0)) continue;   // merged or empty
      const shared = liveSiblingsOnBranch({ pipelineDir, branch, selfId: id, ...(summary.journal.events ? { snapshot: getSnapshot() } : {}) });
      if (shared.error || shared.siblings.length) continue;

      if (!pv) {                                           // no stamp on the task: the verdict recorded for the branch's current head, if any
        pv = storeDefectVerdict(store, branch, sha);
        if (!pv) continue;
        summary.fromStore.push({ id, branch });
      }
      summary.checked += 1;
      if (pv.sha !== sha) { summary.stale.push({ id, branch }); continue; }   // the verdict is for an older commit
      // A worker verdict that rests ONLY on named checks (package.json verifierChecks) is not a defect in the change when the check itself changed afterwards: it waits
      // for the verifier to read the branch again (see checkOnlyVerdict above). Reported as `recheck`, never requeued.
      if (checkOnlyVerdict(pv)) {
        if (checksChangedAt === undefined) checksChangedAt = checksChangedAtMs(git, repoRoot, mainBranch);
        const at = Date.parse(pv.at);
        if (checksChangedAt !== null && Number.isFinite(at) && at < checksChangedAt) { summary.recheck.push({ id, branch }); continue; }
      }
      if (readmits >= MAX_READMITS) { summary.exhausted.push({ id, branch }); continue; }

      const prev = state[branch];
      const same = prev && prev.sha === sha && prev.verdictAt === pv.at;
      const firstSeenAt = same ? prev.firstSeenAt : nowIso;
      nextState[branch] = { sha, verdictAt: pv.at, firstSeenAt, taskId: id };
      if (!same) {
        summary.observed.push({ id, branch });
        if (reconcile && !announced.has(id)) missedEvents.push(id);   // found by the safety-net scan alone: a producer forgot to emit
        continue;
      }
      if (now - Date.parse(firstSeenAt) < SETTLE_MS) { summary.settling.push({ id, branch }); continue; }

      const entry = { id, branch };
      if (!live) { summary.requeued.push({ ...entry, dryRun: true }); continue; }

      const first = String(pv.reasons.find((r) => typeof r === 'string' && r.trim()) || '').trim().slice(0, REASON_CHARS);
      // Re-read the record from filePath: it may have been removed or changed since the pre-pass. A skipped record is never written.
      if (!fsImpl.existsSync(filePath)) { summary.skipped.gone += 1; continue; }
      const task = readJson(filePath, fsImpl);
      if (!task || typeof task !== 'object') { summary.skipped.unreadable += 1; continue; }
      const again = eligibleTask(task, { allowHumanPrioritised: true }) && appliedBranch(task) === branch ? (defectVerdict(task) || storeDefectVerdict(store, branch, sha)) : null;
      if (!sameVerdict(again, pv) || countReadmits(task) !== readmits) { summary.skipped.changed += 1; continue; }
      const repair = linkedRepairOf(pipelineDir, task, fsImpl);
      if (repair && (repair.status === null || OPEN_REPAIR_STATUSES.has(repair.status))) {
        // A repair is building on this branch: the original is left alone, and one history row names the repair (written once per repair).
        summary.held.push({ id, branch, repair: repair.id });
        task.history = Array.isArray(task.history) ? task.history : [];
        const seen = task.history.some((e) => e && e.stage === HELD_STAGE && String(e.detail || '').includes(repair.id));
        if (!seen) {
          task.history.push({ stage: HELD_STAGE, at: nowIso, detail: `${branch} has a needs-work verdict but repair ${repair.id} is ${repair.status || 'unreadable'}; not requeued while the repair is open` });
          writeJson(filePath, task);
        }
        continue;
      }
      pv = again;
      if (!task.promptContext || typeof task.promptContext !== 'object') continue;       // nowhere to carry the reasons: leave it
      task.promptContext.priorVerdict = pv;                                               // a verdict found in the store is stamped now; a stamped one is written back unchanged
      task.history = Array.isArray(task.history) ? task.history : [];
      task.history.push({ stage: READMIT_STAGE, at: nowIso, detail: `${branch} had a needs-work verdict (${first}); requeued once for a redraft with the reviewer's reasons` });
      writeJson(filePath, task);
      const res = await requeue(pipelineDir, repoRoot, task.id, { state: 'done', force: true, keepPriority: true });
      if (!res || res.ok !== true) {
        summary.errors += 1;
        console.error(`[branch-defect-readmit] ${task.id}: requeue failed: ${res && res.error}`);
        continue;
      }
      delete nextState[branch];
      summary.requeued.push(entry);
      superseded++;
      snapshot = null;                                       // the requeued task is now a live sibling on its branch: a stale snapshot would hide that
    } catch (e) {
      summary.errors += 1;
      console.error(`[branch-defect-readmit] ${id || name}: ${e.message}`);
    }
  }

  writeJsonIfChanged(statePath, nextState, prevState);
  finishJournal();
  return summary;
}

module.exports = { taskIdOfBranch, sweepBranchDefects, slimCandidate, defectVerdict, storeDefectVerdict, countReadmits, checkOnlyVerdict, checksChangedAtMs, SETTLE_MS, MAX_READMITS, STATE_FILE, READMIT_STAGE };

if (require.main === module) {
  const { getConfig } = require('./config.js');
  const { detectDefaultBranch } = require('./git-runner.js');
  const cfg = getConfig();
  const dryRun = process.argv.includes('--dry-run');
  sweepBranchDefects({ pipelineDir: cfg.pipelineDir, repoRoot: cfg.repoRoot, mainBranch: detectDefaultBranch(cfg.repoRoot), dryRun }).then((s) => {
    const ids = (a) => (a.length ? ` [${a.map((x) => x.id).join(', ')}]` : '');
    process.stdout.write(`mode=${s.mode} checked=${s.checked} observed=${s.observed.length} settling=${s.settling.length} stale=${s.stale.length} requeued=${s.requeued.length} superseded=${s.superseded}${ids(s.requeued)} exhausted=${s.exhausted.length}${ids(s.exhausted)} errors=${s.errors}${dryRun ? ' (dry run)' : ''}\n`);
  }).catch((e) => { console.error('[branch-defect-readmit]', (e && e.stack) || e); process.exit(1); });
}
