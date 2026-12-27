'use strict';

// Loop reader: reports, for each pipeline loop, when it last produced a result,
// how much work is waiting, and whether it has stopped.
//
// Ledger loops (merge checker, merger) read their jsonl ledger under opsDir,
// only the last LEDGER_CAP_BYTES of it. usualGapMs is the longest gap between
// consecutive results inside that window (a windowed longest gap, not a median).
//
// Queue loops (review, apply) use directory listings and file mtimes only and
// never open a record file.
//
// Queue mapping (folder names are the QUEUE_STATES names in src/task-anywhere.js):
//   review: waiting = entries in review/, results = entries in approved/
//           (a review verdict moves a task into approved)
//   apply:  waiting = entries in approved/, results = entries in done/
//           (apply finishes a task into done)

const defaultFs = require('fs');
const path = require('path');

const LEDGER_CAP_BYTES = 256 * 1024;
const LOOP_ORDER = ['merge checker', 'merger', 'review', 'apply'];

function toMs(at) {
  if (typeof at === 'number') return at;
  return Date.parse(at);
}

// Returns an array of result times (ms) from the last LEDGER_CAP_BYTES of the
// ledger, or null when the ledger file does not exist.
function readLedgerTimes(file, fsImpl) {
  let st;
  try {
    st = fsImpl.statSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  const size = st.size;
  const start = Math.max(0, size - LEDGER_CAP_BYTES);
  const len = size - start;
  const buf = Buffer.alloc(len);
  let got = 0;
  const fd = fsImpl.openSync(file, 'r');
  try {
    while (got < len) {
      const n = fsImpl.readSync(fd, buf, got, len - got, start + got);
      if (n === 0) break;
      got += n;
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  let text = buf.subarray(0, got).toString('utf8');
  if (start > 0) {
    // The window starts mid-line: drop the partial first line.
    const nl = text.indexOf('\n');
    text = nl === -1 ? '' : text.slice(nl + 1);
  }
  const times = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    const t = toMs(rec.at);
    if (!Number.isNaN(t)) times.push(t);
  }
  return times;
}

// Lists the mtimes (ms) of entries directly inside dir. Stats only; never opens
// an entry. A missing directory counts as empty.
function listMtimes(dir, fsImpl) {
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const name of names) {
    let st;
    try {
      st = fsImpl.statSync(path.join(dir, name));
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    out.push(st.mtimeMs);
  }
  return out;
}

// From a list of result times, returns the latest time and the longest gap
// between consecutive times. Requires at least two times.
function summarize(times) {
  const sorted = times.slice().sort((a, b) => a - b);
  let usualGapMs = 0;
  for (let i = 1; i < sorted.length; i++) {
    usualGapMs = Math.max(usualGapMs, sorted[i] - sorted[i - 1]);
  }
  return { lastResultAt: sorted[sorted.length - 1], usualGapMs };
}

function buildLoop(name, { times, waiting, oldestWaitingAt, now }) {
  const known = times.length >= 2;
  if (!known) {
    return {
      name,
      lastResultAt: times.length ? Math.max(...times) : null,
      waiting,
      oldestWaitingAt,
      usualGapMs: null,
      stopped: false,
      unknown: true,
    };
  }
  const { lastResultAt, usualGapMs } = summarize(times);
  const stopped = (now - lastResultAt > usualGapMs) && waiting !== 0;
  return {
    name,
    lastResultAt,
    waiting,
    oldestWaitingAt,
    usualGapMs,
    stopped,
    unknown: false,
  };
}

function ledgerLoop(name, file, now, fsImpl) {
  const times = readLedgerTimes(file, fsImpl);
  if (times === null) {
    return buildLoop(name, { times: [], waiting: null, oldestWaitingAt: null, now });
  }
  // Ledger loops keep waiting null: the ledger does not record pending work.
  return buildLoop(name, { times, waiting: null, oldestWaitingAt: null, now });
}

function queueLoop(name, pipelineDir, waitingFolder, resultFolder, now, fsImpl) {
  const waitingMtimes = listMtimes(path.join(pipelineDir, waitingFolder), fsImpl);
  const resultTimes = listMtimes(path.join(pipelineDir, resultFolder), fsImpl);
  const waiting = waitingMtimes.length;
  const oldestWaitingAt = waiting ? Math.min(...waitingMtimes) : null;
  return buildLoop(name, { times: resultTimes, waiting, oldestWaitingAt, now });
}

function readLoops({ opsDir, pipelineDir, now, fs: fsImpl = defaultFs } = {}) {
  const at = typeof now === 'number' ? now : Date.now();
  const byName = {
    'merge checker': () => ledgerLoop('merge checker', path.join(opsDir, 'checker-ledger.jsonl'), at, fsImpl),
    'merger': () => ledgerLoop('merger', path.join(opsDir, 'merger-ledger.jsonl'), at, fsImpl),
    'review': () => queueLoop('review', pipelineDir, 'review', 'approved', at, fsImpl),
    'apply': () => queueLoop('apply', pipelineDir, 'approved', 'done', at, fsImpl),
  };
  return LOOP_ORDER.map((name) => byName[name]());
}

module.exports = { readLoops, LEDGER_CAP_BYTES, LOOP_ORDER };
