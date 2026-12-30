'use strict';

// Node code drain gate (FF-9/9b). A passive step the heartbeat calls while instances/code-restart-pending.json exists.
// It holds this node through its own pause marker (source code-sync, a short ttl refreshed on every call), then reports
// ready once every lane heartbeat is idle or disabled and no drafting folder holds a task. It never kills a lane, never
// restarts anything, and never touches a pause owned by someone else. There is no timer: the heartbeat is the trigger and
// the wait is bounded by AGENT_MANAGER_CODE_DRAIN_MAX_MIN (default 30) measured from the record's since.
//
// Lane-based drain (2026-12-24): the pause marker carries a `lanes` list of lanes still being held. Each heartbeat the
// drain checks which of those lanes are idle and have no draft; idle lanes are restarted and leave the list. The node
// is held only until every lane has been restarted; a lane that is still building is not interrupted.

const fs = require('fs');
const path = require('path');
const workerSwitch = require('./worker-switch.js');
const notifyModule = require('./notify.js');
const childProcess = require('child_process');
const { PENDING_FILE, AUDIT_FILE } = require('./node-code-restart.js');
const { checkNoPipeline } = require('./node-code-drain-no-pipeline.js');
const { checkLaneOwner } = require('./pid-check.js');
const { readMarker, writeMarker, markRestartDone, MARKER_FILE } = require('./node-code-rollback.js');

const defaultNotify = notifyModule.notify || notifyModule;

const DRAIN_PAUSE_TTL_MIN = 5;
const DEFAULT_MAX_MIN = 30;
const OWN_SOURCE = 'code-sync';
const SHA_PATTERN = /^[0-9a-f]{40}$/;

function toMs(now) {
  const value = typeof now === 'function' ? now() : now;
  const n = Number(value == null ? Date.now() : value);
  return Number.isFinite(n) ? n : Date.now();
}

function limitMinutes(env) {
  const raw = env.AGENT_MANAGER_CODE_DRAIN_MAX_MIN;
  const n = raw == null || String(raw).trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_MIN;
}

// The pending record, or null when it is absent or malformed. A record without a valid newSha and since is not acted on.
function readRecord(file) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (typeof record.newSha !== 'string' || !SHA_PATTERN.test(record.newSha)) return null;
  if (typeof record.since !== 'string' || !Number.isFinite(Date.parse(record.since))) return null;
  return record;
}

// Writes the whole record back atomically (temp file, then rename) so no existing field is lost.
function writeRecord(file, record) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// Default lane reader: the status of every heartbeat JSON under instances/. Files without a status field are not heartbeats
// and are skipped. An unreadable heartbeat reports null, which counts as not idle (conservative).
// A heartbeat whose owner process (daemonPid when present, else pid) is gone or was reused by another program reports 'disabled' (checkLaneOwner).
// A live lane is never touched by this rule, however old its heartbeat is. Without it a lane that died while 'working' blocks every update forever.
function laneIdOf(file, heartbeat) {
  if (heartbeat && typeof heartbeat.laneId === 'string' && heartbeat.laneId) return heartbeat.laneId;
  if (heartbeat && typeof heartbeat.instanceId === 'string' && heartbeat.instanceId) return heartbeat.instanceId;
  return file.replace(/\.json$/, '');
}

// Lane identity and status for every heartbeat: [{ laneId, status }]. procReader is the injectable process table (see pid-check.js).
function readLanes(pipelineDir, procReader) {
  const dir = path.join(pipelineDir, 'instances');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const lanes = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name === PENDING_FILE) continue;
    let heartbeat;
    try {
      heartbeat = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch (e) {
      lanes.push({ laneId: laneIdOf(name, null), status: null });
      continue;
    }
    if (!heartbeat || typeof heartbeat !== 'object' || typeof heartbeat.status !== 'string') continue;
    const owner = checkLaneOwner({ pid: heartbeat.pid, daemonPid: heartbeat.daemonPid, lastHeartbeat: heartbeat.lastHeartbeat, startedAt: heartbeat.startedAt, laneScript: heartbeat.laneScript, laneId: heartbeat.laneId }, procReader);
    lanes.push({ laneId: laneIdOf(name, heartbeat), status: owner === 'gone' ? 'disabled' : heartbeat.status });
  }
  return lanes;
}

function readLaneStatuses(pipelineDir, procReader) {
  return readLanes(pipelineDir, procReader).map((lane) => lane.status);
}

// Default drafts reader: true when any folder under <pipelineDir>/queue/drafting holds a
// non-hidden entry. A folder that cannot be read counts as busy (conservative).
function draftingHasTask(pipelineDir) {
  const root = path.join(pipelineDir, 'queue', 'drafting');
  let folders;
  try {
    folders = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return false;
  }
  return folders.some((entry) => {
    if (!entry.isDirectory()) return false;
    try {
      return fs.readdirSync(path.join(root, entry.name)).some((name) => !name.startsWith('.'));
    } catch (e) {
      return true;
    }
  });
}

// One drain step. Returns none (no pending record), blocked (a foreign node pause holds the node; nothing written to the pause),
// stuck (past the limit; nothing cleared, no lane touched), ready (every lane idle or disabled, no draft), or waiting.
// Notices are fire-and-forget; the once-only guarantee comes from the record flags alerted and stuckAlerted.
// Lanes as { laneId, status }. A plain status string from an injected lanes() is accepted with no lane name.
function normalizeLanes(list) {
  return list.map((lane) => (lane && typeof lane === 'object' ? lane : { laneId: 'unnamed lane', status: lane }));
}

// Names every lane still blocking the drain (status not idle or disabled) and any drafting folder still holding a task.
function blockingText(laneList, draftBusy) {
  const parts = laneList
    .filter((lane) => lane.status !== 'idle' && lane.status !== 'disabled')
    .map((lane) => `${lane.laneId}: ${lane.status == null ? 'unreadable' : lane.status}`);
  if (draftBusy) parts.push('a drafting folder holds a task');
  return parts.length ? `Still blocking: ${parts.join('; ')}.` : 'Nothing was blocking at the last check.';
}

// The unit a lane's worker runs under: am-node-worker-<lane without the worker- prefix>.service.
function laneUnit(laneId) {
  return `am-node-worker-${String(laneId).replace(/^worker-/, '')}.service`;
}

// Is this lane's drafting folder holding a task? An injected drafts() answers for every lane. A missing folder is empty; any other read error counts as busy.
function laneDraftBusy(pipelineDir, laneId, drafts) {
  if (drafts) return drafts();
  try {
    return fs.readdirSync(path.join(pipelineDir, 'queue', 'drafting', laneId)).some((name) => !name.startsWith('.'));
  } catch (e) {
    return e.code !== 'ENOENT';
  }
}

// Does this node really run the lane? A heartbeat record under instances/ (an unreadable one counts: its status is null) or a task in its drafting folder.
// A lane with neither is not running here (for example worker-local on a node that runs cloud lanes only): it is skipped, not waited for.
function laneRunsHere(pipelineDir, laneId, statusOf, drafts) {
  if (statusOf.has(laneId) && statusOf.get(laneId) !== undefined) return true;
  return laneDraftBusy(pipelineDir, laneId, drafts);
}

// The lanes switched on in src/lanes.js (injectable as laneIds()).
function switchedOnLaneIds(env, laneIds) {
  if (laneIds) return laneIds();
  return require('./lanes.js').getLanes(env).map((lane) => lane.id);
}

function drainStep({ pipelineDir, env = process.env, now = Date.now, pauses = workerSwitch, lanes, laneIds, drafts, notify = defaultNotify, procReader, run = defaultRun } = {}) {
  if (!pipelineDir) return 'none';
  const file = path.join(pipelineDir, 'instances', PENDING_FILE);
  const record = readRecord(file);
  // A record whose restart was already attempted (finishDrain) is no longer a drain: it must not re-set the pause.
  if (!record || record.restartAttempted === true) return 'none';

  const nowMs = toMs(now);
  const sha8 = record.newSha.slice(0, 8);
  const send = (key, title, text) => {
    const result = notify({ level: 'urgent', key, title, text }, { env, now: () => nowMs });
    if (result && typeof result.then === 'function') result.then(null, () => {});
  };

  // The limit is checked first, so a node that never drains stops being held by the code-sync pause.
  const sinceMs = Date.parse(record.since);
  if (nowMs - sinceMs > limitMinutes(env) * 60 * 1000) {
    if (!record.stuckAlerted) {
      const stuckLanes = normalizeLanes(lanes ? lanes() : readLanes(pipelineDir, procReader));
      const stuckDraftBusy = drafts ? drafts() : draftingHasTask(pipelineDir);
      send(`code-restart-stuck:${sha8}`, 'Node code restart stuck', `The restart for ${sha8} has not drained within the limit. ${blockingText(stuckLanes, stuckDraftBusy)} No lane was stopped; the code-sync pause lapses on its own.`);
      writeRecord(file, { ...record, stuckAlerted: true });
    }
    return 'stuck';
  }

  const current = pauses.readPause('node', env, nowMs);
  // A lane-scoped marker (non-empty lanes list) does not pause the whole node, so it does not block this drain.
  const lanePaused = !!(current && Array.isArray(current.lanes) && current.lanes.length);
  if (current && !lanePaused && current.source !== OWN_SOURCE) {
    if (!record.alerted) {
      send(`code-restart-blocked:${sha8}`, 'Node code restart blocked', `A ${current.source || 'foreign'} pause holds this node. The restart for ${sha8} waits for it to clear. Nothing was changed.`);
      writeRecord(file, { ...record, alerted: true });
    }
    return 'blocked';
  }

  const allIds = switchedOnLaneIds(env, laneIds);
  const statusList = normalizeLanes(lanes ? lanes() : readLanes(pipelineDir, procReader));
  const statusOf = new Map(statusList.map((lane) => [lane.laneId, lane.status]));
  // Lanes this node does not run are not waited for (and never restarted). They are named once in the record as skipped; the record is removed when the update ends.
  const runsHere = (id) => laneRunsHere(pipelineDir, id, statusOf, drafts);
  const ids = allIds.filter(runsHere);
  // record.lanesLeft is the list the marker still holds; null on the first step, before this drain has written one.
  // A marker already on disk may name a lane this node does not run: that lane is dropped from the list so the drain can finish.
  const onDisk = Array.isArray(record.lanesLeft) ? record.lanesLeft : null;
  const previous = onDisk === null ? null : onDisk.filter(runsHere);
  const held = previous || [];
  const seen = Array.isArray(record.lanesSeen) ? record.lanesSeen : [];
  const skippedNow = [...allIds, ...(onDisk || [])].filter((id) => !runsHere(id));
  const lanesSkipped = [...new Set([...(Array.isArray(record.lanesSkipped) ? record.lanesSkipped : []), ...skippedNow])];
  const laneFree = (id) => {
    const status = statusOf.get(id);
    return (status === 'idle' || status === 'disabled') && !laneDraftBusy(pipelineDir, id, drafts);
  };
  // A lane held at the previous heartbeat, idle and with no draft, is restarted now. A lane seen for the first time now waits one heartbeat.
  const restarted = held.filter(laneFree);
  const firstSeen = ids.filter((id) => !held.includes(id) && !seen.includes(id));
  const units = [];
  if (previous === null) {
    for (const unit of restartUnits(env)) units.push(unit);
  }
  for (const id of restarted) {
    const unit = laneUnit(id);
    if (!units.includes(unit)) units.push(unit);
  }
  for (const unit of units) {
    try {
      run('systemctl', ['--user', 'restart', unit]);
    } catch (e) {
      const lane = restarted.find((id) => laneUnit(id) === unit);
      if (lane) {
        send(`code-restart-failed:${sha8}:${lane}`, 'Node code restart failed', `The restart of lane ${lane} for ${sha8} failed (${e.message}). Its build was not stopped and the other lanes go on.`);
      }
    }
  }
  // A lane whose restart failed leaves the list too: it may claim again, and the notice above is the operator's route.
  const left = [...held.filter((id) => !restarted.includes(id)), ...firstSeen];
  const lanesSeen = [...new Set([...seen, ...ids, ...restarted])];
  const done = left.length === 0;
  writeRecord(file, { ...record, lanesLeft: left, lanesSeen, lanesSkipped, ...(done ? { restartAttempted: true, restartAt: new Date(nowMs).toISOString() } : {}) });
  if (done) {
    if (current && current.source === OWN_SOURCE) pauses.clearPause('node', env);
    return 'ready';
  }
  pauses.setPause('node', { source: OWN_SOURCE, reason: `code-restart pending for ${sha8}`, ttlMin: DRAIN_PAUSE_TTL_MIN, lanes: left }, env, nowMs);
  return 'waiting';
}

const DEFAULT_RESTART_UNITS = ['am-node-pull.service'];
const RESTART_MODES = ['on', 'dry-run'];

function defaultRun(cmd, args, opts) {
  return childProcess.execFileSync(cmd, args, { encoding: 'utf8', timeout: 30000, ...opts });
}

// Units from AGENT_MANAGER_CODE_RESTART_UNITS (comma separated). Unset means the default unit; an empty value means none.
function restartUnits(env) {
  if (env.AGENT_MANAGER_CODE_RESTART_UNITS == null) return DEFAULT_RESTART_UNITS.slice();
  return String(env.AGENT_MANAGER_CODE_RESTART_UNITS).split(',').map((u) => u.trim()).filter(Boolean);
}

// Worker units from AGENT_MANAGER_CODE_RESTART_WORKER_UNITS (comma separated): the node's lane workers (am-node-worker-<lane>). Unset or empty means none.
function workerUnits(env) {
  const raw = env.AGENT_MANAGER_CODE_RESTART_WORKER_UNITS;
  if (raw == null) return [];
  return String(raw).split(',').map((u) => u.trim()).filter(Boolean);
}

// Appends one JSON line to instances/code-restart.log. Best effort: an audit failure never changes the outcome.
function auditLine(pipelineDir, line) {
  try {
    fs.appendFileSync(path.join(pipelineDir, 'instances', AUDIT_FILE), `${JSON.stringify(line)}\n`);
  } catch (e) { /* best effort */ }
}

// Finishes a restart that drainStep already marked attempted (every lane restarted, lanesLeft empty) but whose finish never ran: launch.sh, the pending
// file removal and markRestartDone. It acts only when the checked-out sha is the record's newSha (checkedOutSha, else git rev-parse HEAD in
// AGENT_MANAGER_REPO_ROOT); otherwise it returns 'none'. Unit restarts are not run again. Any throw returns 'failed' and leaves restartDone false.
function finishAttempted({ pipelineDir, env, run, now, record, file, checkedOutSha }) {
  if (!Array.isArray(record.lanesLeft) || record.lanesLeft.length !== 0) return 'none';
  const at = new Date(toMs(now)).toISOString();
  try {
    let head = checkedOutSha;
    if (head == null) {
      const root = env.AGENT_MANAGER_REPO_ROOT;
      if (!root) return 'none';
      head = String(run('git', ['-C', root, 'rev-parse', 'HEAD'])).trim();
    }
    if (head !== record.newSha) return 'none';
    if (record.pipeline === true && !checkNoPipeline({ env })) {
      const root = env.AGENT_MANAGER_REPO_ROOT;
      if (!root) throw new Error('AGENT_MANAGER_REPO_ROOT is not set');
      run(path.join(root, 'scripts', 'launch.sh'), [], { cwd: root });
      auditLine(pipelineDir, { at, newSha: record.newSha, step: 'launch.sh', ok: true, error: null });
    } else {
      auditLine(pipelineDir, { at, newSha: record.newSha, step: 'launch.sh', ok: true, result: 'skipped', reason: record.pipeline === true ? 'no pipeline on this node' : 'record has no pipeline', error: null });
    }
    try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    markRestartDone({ pipelineDir });
    return 'restarted';
  } catch (e) {
    auditLine(pipelineDir, { at, newSha: record.newSha, step: 'finish', ok: false, error: String((e && e.message) || e) });
    return 'failed';
  }
}

// Runs the restart for a record that drainStep reported ready. Units run first (systemctl --user restart), then launch.sh.
// Returns 'off' (AGENT_MANAGER_CODE_PULL is not on or dry-run), 'none' (no record, or already attempted), 'dry-run',
// 'restarted' or 'failed'. The record is marked restartAttempted before any command, so a later heartbeat never repeats it.
// On failure the record stays, the pause is still cleared (the node is not left paused) and ONE notice is sent.
function finishDrain({ pipelineDir, env = process.env, run = defaultRun, notify = defaultNotify, now = Date.now, pauses = workerSwitch, checkedOutSha } = {}) {
  if (!pipelineDir) return 'none';
  const mode = String(env.AGENT_MANAGER_CODE_PULL == null ? 'off' : env.AGENT_MANAGER_CODE_PULL).trim();
  if (!RESTART_MODES.includes(mode)) return 'off';
  const file = path.join(pipelineDir, 'instances', PENDING_FILE);
  const record = readRecord(file);
  if (!record) return 'none';
  if (record.restartAttempted === true) return finishAttempted({ pipelineDir, env, run, now, record, file, checkedOutSha });

  const nowMs = toMs(now);
  const at = new Date(nowMs).toISOString();
  const sha8 = record.newSha.slice(0, 8);

  const steps = [];
  if (record.units === true) {
    for (const unit of restartUnits(env)) {
      steps.push({ name: `restart ${unit}`, cmd: 'systemctl', args: ['--user', 'restart', unit] });
    }
  }
  // A pipeline-rule match on a node with no pipeline: launch.sh is skipped below, so the lane workers would keep the code they read at start. Restart them here, after the same drain,
  // deduplicated against the units above.
  if (record.pipeline === true && checkNoPipeline({ env })) {
    const unitsDone = restartUnits(env);
    for (const unit of workerUnits(env)) {
      if (!unitsDone.includes(unit)) steps.push({ name: `restart ${unit}`, cmd: 'systemctl', args: ['--user', 'restart', unit] });
    }
  }
  if (record.pipeline === true) {
    const root = env.AGENT_MANAGER_REPO_ROOT;
    // A node with no pipeline (checkNoPipeline) has no launch.sh to run: that one step is skipped and audited, the unit restarts above still run.
    if (checkNoPipeline({ env })) steps.push({ name: 'launch.sh', cmd: null, args: [], skipped: 'no pipeline on this node' });
    else if (root) steps.push({ name: 'launch.sh', cmd: path.join(root, 'scripts', 'launch.sh'), args: [], cwd: root });
    else steps.push({ name: 'launch.sh', cmd: null, args: [], error: 'AGENT_MANAGER_REPO_ROOT is not set' });
  }

  if (mode === 'dry-run') {
    for (const step of steps) {
      auditLine(pipelineDir, { at, newSha: record.newSha, step: step.name, result: step.skipped ? 'skipped' : 'dry-run', ...(step.skipped ? { reason: step.skipped } : {}), command: step.cmd ? [step.cmd, ...step.args].join(' ') : null, error: step.error || null });
    }
    return 'dry-run';
  }

  writeRecord(file, { ...record, restartAttempted: true, restartAt: at });
  const marker = readMarker(pipelineDir);
  if (marker) {
    try {
      writeMarker(pipelineDir, { ...marker, restartAttemptedAt: at });
    } catch (e) { /* the marker write is best effort */ }
  }
  let failed = 0;
  const failedNames = [];
  for (const step of steps) {
    if (step.skipped) {
      auditLine(pipelineDir, { at, newSha: record.newSha, step: step.name, ok: true, result: 'skipped', reason: step.skipped, error: null });
      continue;
    }
    let ok = true;
    let error = step.error || null;
    if (!step.error) {
      try {
        run(step.cmd, step.args, { cwd: step.cwd });
      } catch (e) {
        ok = false;
        error = e.message;
      }
    } else {
      ok = false;
    }
    if (!ok) {
      failed += 1;
      failedNames.push(step.name);
    }
    auditLine(pipelineDir, { at, newSha: record.newSha, step: step.name, ok, error });
  }

  const current = pauses.readPause('node', env, nowMs);
  if (current && current.source === OWN_SOURCE) pauses.clearPause('node', env);

  if (failed > 0) {
    const result = notify({
      level: 'urgent',
      key: `code-restart-failed:${sha8}`,
      title: 'Node code restart failed',
      text: `${failed} of ${steps.length} restart step(s) for ${sha8} failed (${failedNames.join(', ')}); see instances/code-restart.log. The code-sync pause was cleared so the node is not left paused.`,
    }, { env, now: () => nowMs });
    if (result && typeof result.then === 'function') result.then(null, () => {});
    return 'failed';
  }
  try {
    fs.unlinkSync(file);
  } catch (e) { /* already gone */ }
  return 'restarted';
}

module.exports = { drainStep, finishDrain, readLanes, readLaneStatuses, draftingHasTask, workerUnits, restartUnits, DRAIN_PAUSE_TTL_MIN, DEFAULT_MAX_MIN };
