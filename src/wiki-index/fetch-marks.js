'use strict';

// Fetch marks: one small file per repo in the state folder, so the index runs that overlap share one git fetch per repo
// instead of each fetching it. A mark records who is fetching (pid, realpath, startedAt, deadline) and, once the fetch
// ends, when it completed and whether it succeeded. Only this module writes mark files.
//
// Decision rules (claimFetch):
//   - a completed ok mark finished at or after the run started is shared (the fetch is fresh enough for this run);
//   - a completed mark that failed, or finished before the run started, means fetch;
//   - an in-progress mark whose holder is alive and whose deadline has not passed means wait for it;
//   - an in-progress mark with a dead holder or a passed deadline is taken over: fetch.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { stateDir, readJson, writeJson, realOf } = require('./state.js');

// The same 120 s bound the git fetch itself runs under (remote-head.js FETCH_TIMEOUT_MS).
const FETCH_DEADLINE_MS = 120 * 1000;

const marksDir = () => path.join(stateDir(process.env), 'fetch-marks');
const markFile = (repoRoot) => path.join(marksDir(), `${crypto.createHash('sha256').update(realOf(repoRoot)).digest('hex')}.json`);

// Times are epoch milliseconds or ISO strings; both are accepted.
const toMs = (value) => (typeof value === 'number' ? value : Date.parse(value));
const iso = (ms) => new Date(ms).toISOString();

// -> the mark, or null when there is none, it cannot be read, or it is not an object (a corrupt file is treated as absent).
function readMark(repoRoot) {
  let mark;
  try {
    mark = readJson(markFile(repoRoot), null);
  } catch {
    return null;
  }
  return mark && typeof mark === 'object' && !Array.isArray(mark) ? mark : null;
}

// A holder is alive when the signal-0 probe succeeds, or fails with EPERM (the process exists but is not ours).
function holderAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const isCompleted = (mark) => mark.completedAt != null;

function isLiveInProgress(mark, nowMs) {
  return !isCompleted(mark) && toMs(mark.deadline) > nowMs && holderAlive(mark.pid);
}

// -> { shared: mark } | { waitFor: mark } | { fetch: true }. Writes an in-progress mark when it returns { fetch: true }.
// Throws when the marks directory cannot be written.
function claimFetch(repoRoot, { runStartedAt, pid, now } = {}) {
  const nowMs = toMs(now === undefined ? Date.now() : now);
  const mark = readMark(repoRoot);
  if (mark && isCompleted(mark)) {
    if (mark.ok === true && toMs(mark.completedAt) >= toMs(runStartedAt)) return { shared: mark };
  } else if (mark && isLiveInProgress(mark, nowMs)) {
    return { waitFor: mark };
  }
  writeJson(markFile(repoRoot), {
    realpath: realOf(repoRoot),
    pid,
    startedAt: iso(nowMs),
    deadline: iso(nowMs + FETCH_DEADLINE_MS),
  });
  return { fetch: true };
}

// Records the end of this repo's fetch. -> the mark written.
function finishFetch(repoRoot, { ok, error, now } = {}) {
  const nowMs = toMs(now === undefined ? Date.now() : now);
  const prev = readMark(repoRoot) || {};
  const mark = {
    realpath: realOf(repoRoot),
    pid: prev.pid !== undefined ? prev.pid : process.pid,
    startedAt: prev.startedAt !== undefined ? prev.startedAt : iso(nowMs),
    deadline: prev.deadline !== undefined ? prev.deadline : iso(nowMs + FETCH_DEADLINE_MS),
    completedAt: iso(nowMs),
    ok: ok === true,
  };
  if (error) mark.error = String(error);
  writeJson(markFile(repoRoot), mark);
  return mark;
}

// Calls onChange(mark) whenever this repo's mark file changes (event-driven). -> a function that stops watching.
function watchMarks(repoRoot, onChange) {
  const dir = marksDir();
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(markFile(repoRoot));
  const watcher = fs.watch(dir, (event, file) => {
    if (file === name) onChange(readMark(repoRoot));
  });
  watcher.on('error', () => {});
  return () => watcher.close();
}

module.exports = { readMark, claimFetch, finishFetch, watchMarks, FETCH_DEADLINE_MS };
