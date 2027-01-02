'use strict';

// Operator on/off switch for one worker lane (Workers tab toggle; docs/agents/lanes.md "Switching a worker off").
//
// State is a marker file per worker in a GLOBAL state directory, so it survives pipeline restarts and a change of active project. A switched-off worker
// keeps running: scripts/local-worker.sh checks the marker at the top of every tick, writes a heartbeat with status disabled, and claims or resumes
// nothing. A task already in flight finishes first (the check is once per tick). Only worker lanes (worker-<letters or digits>) have a switch; the id is
// validated so it can never name a path outside the directory.
//
//   AGENT_MANAGER_DISABLED_WORKERS_DIR   override of the directory (tests); default $HOME/.local/state/agent-manager/disabled-workers
//
// CLI (the bash worker and the dashboard shell out to it so the rule lives once):
//   node src/worker-switch.js is-disabled <id>   exit 0 when switched off, 1 otherwise (also for an invalid id); prints nothing
//   node src/worker-switch.js disable <id> | enable <id>
//   node src/worker-switch.js list               JSON array of switched-off ids
//   node src/worker-switch.js dir                the marker directory
//   node src/worker-switch.js pause <node|global|sweeps> [--reason <text>] [--source <text>] [--ttl-min <n>]
//   node src/worker-switch.js resume <node|global>
//   node src/worker-switch.js pause-status       JSON {node, global, workers}
//   node src/worker-switch.js sweep-check        exit 0 not paused (no marker, or expired: the file is left alone), 10 paused (prints reason, time left, source), 2 marker unreadable or malformed
// sweeps (2026-12-29): a third scope, _pause-sweeps, for the background sweeps. It holds no lane: isDisabled and isSwitchedOff ignore it; each sweep asks sweep-check on its own tick.
//
// Machine pauses (multi-node plan, 2026-11-11): two more marker files in the same directory, `_pause-node` (this machine claims nothing) and
// `_pause-global` (the whole system is paused; other machines receive it through their heartbeat reply). The leading underscore means they can never be a
// worker id, so listDisabled() and every existing caller are unaffected. Each holds {scope, reason, source, setAt, expiresAt}. isDisabled(id) is true when
// the worker's own marker exists OR either pause is active, so scripts/local-worker.sh needs no change. A pause with an expiresAt in the past, a missing
// file and an unreadable or malformed file all count as NOT paused: the flag expires by itself and a broken switch must never stall the pipeline.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');

const WORKER_ID_RE = /^worker-[a-z0-9]+$/;
const PAUSE_SCOPES = ['node', 'global', 'sweeps'];

function switchDir(env = process.env) {
  const override = String(env.AGENT_MANAGER_DISABLED_WORKERS_DIR || '').trim();
  if (override) return override;
  return path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'disabled-workers');
}

function isValidWorkerId(id) {
  return typeof id === 'string' && WORKER_ID_RE.test(id);
}

function toMs(now) {
  const n = Number(now); // a Date converts to its milliseconds
  return Number.isFinite(n) ? n : Date.now();
}

function isPauseScope(scope) {
  return PAUSE_SCOPES.includes(scope);
}

function pausePath(scope, env) {
  return path.join(switchDir(env), `_pause-${scope}`);
}

// The active pause marker for a scope, or null (no file, expired, unreadable, malformed or an unknown scope).
function readPause(scope, env = process.env, now = Date.now()) {
  if (!isPauseScope(scope)) return null;
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(pausePath(scope, env), 'utf8'));
  } catch (e) {
    return null;
  }
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  if (marker.expiresAt != null) {
    const expires = Date.parse(marker.expiresAt);
    if (!Number.isFinite(expires) || expires <= toMs(now)) return null;
  }
  return marker;
}

// The lanes list a node pause is scoped to (step 1 of the lane-scoped node pause). [] = no list: the pause holds every lane, as before. A list must be an
// array of non-empty worker ids; any other value throws. Duplicates are removed.
function lanesList(lanes) {
  if (lanes === undefined || lanes === null) return [];
  if (!Array.isArray(lanes) || !lanes.every((id) => typeof id === 'string' && id.trim() !== '')) throw new Error(`invalid lanes ${JSON.stringify(lanes)}`);
  return [...new Set(lanes.map((id) => id.trim()))];
}

// Writes the pause marker for a scope (replacing any existing one) and returns it. ttlMin makes expiresAt = now + ttlMin minutes; without it the pause
// never expires. An unknown scope or a ttlMin that is not a positive number throws.
function setPause(scope, { reason, source, ttlMin, lanes } = {}, env = process.env, now = Date.now()) {
  if (!isPauseScope(scope)) throw new Error(`invalid pause scope ${JSON.stringify(scope)}`);
  if (ttlMin !== undefined && ttlMin !== null && !(Number.isFinite(Number(ttlMin)) && Number(ttlMin) > 0)) throw new Error(`invalid ttlMin ${JSON.stringify(ttlMin)}`);
  const at = toMs(now);
  const list = lanesList(lanes);
  const marker = {
    scope,
    reason: reason == null ? '' : String(reason),
    source: source == null || String(source) === '' ? 'operator' : String(source),
    setAt: new Date(at).toISOString(),
    expiresAt: ttlMin === undefined || ttlMin === null ? null : new Date(at + Number(ttlMin) * 60 * 1000).toISOString(),
  };
  fs.mkdirSync(switchDir(env), { recursive: true });
  if (list.length) marker.lanes = list;
  writeJsonAtomicSync(pausePath(scope, env), marker);
  return marker;
}

// The sweeps pause, read by a sweep's own tick through the sweep-check CLI. Never throws. {code: 0} = not paused (no marker, or an expired one: the file is left as it is);
// {code: 10, marker, minutesLeft} = paused (minutesLeft null when the pause has no expiry); {code: 2, error} = the marker is unreadable, malformed or has a bad expiresAt.
function sweepCheck(env = process.env, now = Date.now()) {
  let text;
  try {
    text = fs.readFileSync(pausePath('sweeps', env), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { code: 0 };
    return { code: 2, error: `sweeps marker unreadable (${e.message})` };
  }
  let marker;
  try {
    marker = JSON.parse(text);
  } catch (e) {
    return { code: 2, error: `sweeps marker is not JSON (${e.message})` };
  }
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return { code: 2, error: 'sweeps marker is not a JSON object' };
  if (marker.expiresAt == null) return { code: 10, marker, minutesLeft: null };
  const expires = typeof marker.expiresAt === 'string' ? Date.parse(marker.expiresAt) : NaN;
  if (!Number.isFinite(expires)) return { code: 2, error: 'sweeps marker expiresAt is not a date' };
  if (expires <= toMs(now)) return { code: 0 };
  return { code: 10, marker, minutesLeft: Math.ceil((expires - toMs(now)) / 60000) };
}

// Removes the pause marker for a scope. Returns true when one was removed, false when there was none. An unknown scope throws.
function clearPause(scope, env = process.env) {
  if (!isPauseScope(scope)) throw new Error(`invalid pause scope ${JSON.stringify(scope)}`);
  try {
    fs.unlinkSync(pausePath(scope, env));
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}

// --- 'on until': a lane switched on for a set time (owner 2026-11-30) ---------------------------------------------------------------------------------
// <switch dir>/<id>.until holds {until, setAt, source}. No file means NO limit: the lane is on until someone switches it off, as before. There is no
// maximum and no default time. Nothing here runs on a timer: the lane's own tick asks is-disabled (scripts/agent-manager-common.sh worker_switched_off),
// and that question first turns a time that has passed into the normal disabled marker (expireIfDue). A missing, unreadable or malformed file, or an
// `until` that is not a date, counts as NO limit: a broken file must never switch a lane off, and it never switches one on either (the disabled marker
// alone decides off).
function untilPath(id, env) {
  return path.join(switchDir(env), `${id}.until`);
}

// {until, setAt, source} or null.
function readEnabledUntil(id, env = process.env) {
  if (!isValidWorkerId(id)) return null;
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(untilPath(id, env), 'utf8'));
  } catch (e) {
    return null;
  }
  if (!marker || typeof marker !== 'object' || typeof marker.until !== 'string' || !Number.isFinite(Date.parse(marker.until))) return null;
  return { until: new Date(Date.parse(marker.until)).toISOString(), setAt: typeof marker.setAt === 'string' ? marker.setAt : null, source: typeof marker.source === 'string' ? marker.source : null };
}

// Writes the 'on until' time (replacing any other) and returns the marker. It does not switch the lane on: the caller does that (setDisabled(id, false)).
function setEnabledUntil(id, untilIso, source, env = process.env, now = Date.now()) {
  if (!isValidWorkerId(id)) throw new Error(`invalid worker id ${JSON.stringify(id)}`);
  const ms = Date.parse(untilIso);
  if (typeof untilIso !== 'string' || !Number.isFinite(ms)) throw new Error('until must be a date and time (ISO 8601)');
  const marker = { until: new Date(ms).toISOString(), setAt: new Date(toMs(now)).toISOString(), source: source === undefined || source === null || source === '' ? 'operator' : String(source) };
  fs.mkdirSync(switchDir(env), { recursive: true });
  writeJsonAtomicSync(untilPath(id, env), marker);
  return marker;
}

// Removes the 'on until' time (a no-op when there is none): the lane then has no limit.
function clearEnabledUntil(id, env = process.env) {
  if (!isValidWorkerId(id)) throw new Error(`invalid worker id ${JSON.stringify(id)}`);
  try {
    fs.unlinkSync(untilPath(id, env));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

// When the lane's 'on until' time has passed: write the normal disabled marker (with the reason and the time, so the log and the Workers tab can say why),
// remove the .until file and return true. Otherwise false. Never throws: a failure counts as not expired, and the next tick asks again.
function expireIfDue(id, env = process.env, now = Date.now()) {
  try {
    const marker = readEnabledUntil(id, env);
    if (!marker || Date.parse(marker.until) > toMs(now)) return false;
    fs.mkdirSync(switchDir(env), { recursive: true });
    fs.writeFileSync(path.join(switchDir(env), id), `${JSON.stringify({ disabledAt: new Date(toMs(now)).toISOString(), reason: 'on-until-passed', until: marker.until })}\n`);
    clearEnabledUntil(id, env);
    return true;
  } catch (e) {
    return false;
  }
}

// The lane's OWN switch only: its Workers-tab marker, or an 'on until' time that has passed. A node or global pause is not counted here (isDisabled adds
// those): a pause lets running tasks finish, while a cloud lane that was switched off must stop spending at once (src/ollama-http.js cloudLaneOffError).
function isSwitchedOff(id, env = process.env, now = Date.now()) {
  if (!isValidWorkerId(id)) return false;
  if (fs.existsSync(path.join(switchDir(env), id))) return true;
  const limit = readEnabledUntil(id, env);                       // a time that has passed is off even before a tick turned it into the marker
  return !!(limit && Date.parse(limit.until) <= toMs(now));
}

// Does this node pause marker hold this lane? (owner 2026-12-23, design-rx580-site-yield R1-R4 are about lanes whose model runs on this machine's graphics card.)
// A pause whose source is exactly 'site-traffic' (a website visitor, src/site-traffic-monitor.js) holds only lanes whose model runs on the node: a cloud lane
// (src/lanes.js provider 'cloud', lane.cloud === true) keeps working. Every other pause (operator, dashboard, global, site-backstop for load or low RAM, a
// missing or unknown source) holds every lane, and so does a lane that is unknown or whose kind cannot be read. No marker = holds nothing.
const LOCAL_ONLY_PAUSE_SOURCES = ['site-traffic'];
function pauseHoldsLane(marker, lane) {
  if (!marker) return false;
  try {
    if (typeof marker !== 'object' || !LOCAL_ONLY_PAUSE_SOURCES.includes(marker.source)) return true;
    return !(lane && typeof lane === 'object' && lane.cloud === true);
  } catch (e) {
    return true;
  }
}

// Does the node pause hold the lane with this id? The lane is looked up (lazily: src/lanes.js requires a module that requires this one) only for a site-traffic
// pause, so every other pause costs what it did before. A lookup that fails holds the lane.
function nodePauseHolds(id, env = process.env, now = Date.now(), deps = {}) {
  const marker = readPause('node', env, now);
  if (!marker) return false;
  if (Array.isArray(marker.lanes) && marker.lanes.length) return marker.lanes.includes(id);
  if (!LOCAL_ONLY_PAUSE_SOURCES.includes(marker.source)) return true;
  let lane = null;
  try {
    lane = (deps.laneById || ((laneId) => require('./lanes.js').laneById(laneId, env)))(id);
  } catch (e) {
    return true;
  }
  return pauseHoldsLane(marker, lane);
}

function isDisabled(id, env = process.env, now = Date.now(), deps = {}) {
  if (!isValidWorkerId(id)) return false;
  if (isSwitchedOff(id, env, now)) return true;
  return nodePauseHolds(id, env, now, deps) || readPause('global', env, now) !== null;
}

// disabled true writes the marker, false removes it (a no-op when there is none). Returns the new disabled state. An invalid id throws.
function setDisabled(id, disabled, env = process.env, reason) {
  if (!isValidWorkerId(id)) throw new Error(`invalid worker id ${JSON.stringify(id)}`);
  const dir = switchDir(env);
  const marker = path.join(dir, id);
  if (disabled) {
    fs.mkdirSync(dir, { recursive: true });
    const body = { disabledAt: new Date().toISOString() };
    if (reason !== undefined) body.reason = reason;
    fs.writeFileSync(marker, `${JSON.stringify(body)}\n`);
    clearEnabledUntil(id, env);                                   // off clears the limit: a later switch-on is not undone by a stale time
    return true;
  }
  try {
    fs.unlinkSync(marker);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  return false;
}

function listDisabled(env = process.env) {
  try {
    return fs.readdirSync(switchDir(env)).filter(isValidWorkerId).sort();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

function pauseStatus(env = process.env, now = Date.now()) {
  return { node: readPause('node', env, now), global: readPause('global', env, now), workers: listDisabled(env) };
}

module.exports = { readEnabledUntil, setEnabledUntil, clearEnabledUntil, expireIfDue, switchDir, isValidWorkerId, isSwitchedOff, isDisabled, setDisabled, listDisabled, PAUSE_SCOPES, LOCAL_ONLY_PAUSE_SOURCES, readPause, setPause, clearPause, pauseStatus, pauseHoldsLane, nodePauseHolds, sweepCheck };

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const [cmd, id] = args;
  try {
    if (cmd === 'is-disabled') { expireIfDue(id); process.exit(isDisabled(id) ? 0 : 1); }   // the lane's tick asks this: a passed 'on until' time becomes the marker here
    else if (cmd === 'until') { const m = setEnabledUntil(id, args[2], flagValue(args, '--source')); console.log(JSON.stringify(m)); }
    else if (cmd === 'until-clear') clearEnabledUntil(id);
    else if (cmd === 'until-show') console.log(JSON.stringify(readEnabledUntil(id)));
    else if (cmd === 'expire') console.log(JSON.stringify(expireIfDue(id)));
    else if (cmd === 'disable') setDisabled(id, true);
    else if (cmd === 'enable') setDisabled(id, false);
    else if (cmd === 'list') console.log(JSON.stringify(listDisabled()));
    else if (cmd === 'dir') console.log(switchDir());
    else if (cmd === 'pause' || cmd === 'resume') {
      if (!isPauseScope(id)) { console.error(`usage: worker-switch.js ${cmd} <${PAUSE_SCOPES.join('|')}>${cmd === 'pause' ? ' [--reason <text>] [--source <text>] [--ttl-min <n>]' : ''}`); process.exit(2); }
      if (cmd === 'resume') clearPause(id);
      else {
        const ttl = flagValue(args, '--ttl-min');
        if (ttl !== undefined && !(Number.isFinite(Number(ttl)) && Number(ttl) > 0)) { console.error('--ttl-min must be a positive number'); process.exit(2); }
        setPause(id, { reason: flagValue(args, '--reason'), source: flagValue(args, '--source'), ttlMin: ttl === undefined ? undefined : Number(ttl) });
      }
    }
    else if (cmd === 'pause-status') console.log(JSON.stringify(pauseStatus()));
    else if (cmd === 'sweep-check') {
      const r = sweepCheck();
      if (r.code === 10) console.log(`sweeps paused: ${String(r.marker.reason || '(no reason given)')}; ${r.minutesLeft === null ? 'no time limit' : `${r.minutesLeft} min left`}; source ${String(r.marker.source || 'unknown')}`);
      else if (r.code === 2) console.error(`sweep-check: ${r.error}`);
      process.exit(r.code);
    }
    else { console.error('usage: worker-switch.js is-disabled|disable|enable <worker-id> | until <worker-id> <iso time> [--source <text>] | until-clear|until-show|expire <worker-id> | pause|resume <node|global|sweeps> | pause-status | sweep-check | list | dir'); process.exit(2); }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
