'use strict';

// CPU sampler for the local llama-server process. Reads /proc only; never writes.
// Gated by LOCAL_MODEL_CPU_LOG: when unset, both hooks are no-ops that read nothing and
// log nothing. Best-effort: a failure is reported as ONE console.error line and yields a
// null-field record, never a throw into the caller. Records carry pid, CPU seconds,
// thread count and token counts only -- never prompt or response text.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_CLK_TCK = 100;
const PROC_ROOT = '/proc';
const LLAMA_COMM = 'llama-server';

let cachedClkTck = null;
const pidCache = new Map(); // procRoot -> pid of llama-server

function defaultExec(args) {
  return execFileSync('getconf', args, { encoding: 'utf8' });
}

function readClkTck(exec) {
  try {
    const n = parseInt(String(exec(['CLK_TCK'])).trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : DEFAULT_CLK_TCK;
  } catch {
    return DEFAULT_CLK_TCK;
  }
}

// Cached for the default getconf call. Passing { exec } bypasses the cache (for tests).
function getClkTck({ exec } = {}) {
  if (exec) return readClkTck(exec);
  if (cachedClkTck == null) cachedClkTck = readClkTck(defaultExec);
  return cachedClkTck;
}

// /proc/<pid>/stat: the command name is in parentheses and may itself contain spaces
// or ')', so split at the FIRST '(' and the LAST ')'. Fields after that are
// state(3) ppid(4) ... utime(14) stime(15) ... num_threads(20).
function statFieldsAfterComm(line) {
  if (typeof line !== 'string') return null;
  const open = line.indexOf('(');
  const close = line.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  return line.slice(close + 1).trim().split(/\s+/);
}

// Returns utime + stime in clock ticks, or null if the line is malformed.
function parseStatLine(line) {
  const f = statFieldsAfterComm(line);
  if (!f || f.length < 13) return null;
  const utime = Number(f[11]);
  const stime = Number(f[12]);
  if (!Number.isInteger(utime) || !Number.isInteger(stime)) return null;
  return utime + stime;
}

// Returns num_threads (field 20), or null if the line is malformed.
function parseThreads(line) {
  const f = statFieldsAfterComm(line);
  if (!f || f.length < 18) return null;
  const n = Number(f[17]);
  return Number.isInteger(n) ? n : null;
}

function ticksToSeconds(ticks, clkTck) {
  const hz = clkTck == null ? getClkTck() : clkTck;
  return ticks / hz;
}

// Scans procRoot for a process whose comm is llama-server. A found pid is cached per
// procRoot, so the scan runs once per process. A missing pid returns null (not cached).
// An unreadable procRoot throws; the hooks catch it.
function findLlamaPid(procRoot = PROC_ROOT) {
  if (pidCache.has(procRoot)) return pidCache.get(procRoot);
  const entries = fs.readdirSync(procRoot);
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let comm;
    try {
      comm = fs.readFileSync(path.join(procRoot, name, 'comm'), 'utf8').trim();
    } catch {
      continue; // process exited between readdir and read
    }
    if (comm === LLAMA_COMM) {
      const pid = Number(name);
      pidCache.set(procRoot, pid);
      return pid;
    }
  }
  return null;
}

function isSamplerEnabled() {
  return Boolean(process.env.LOCAL_MODEL_CPU_LOG);
}

function readStatLine(procRoot, pid) {
  return fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
}

function nullRecord() {
  return { pid: null, cpuSeconds: null, threads: null, evalCount: null, promptEvalCount: null };
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function reportError(phase, err) {
  const msg = err && err.message ? err.message : String(err);
  console.error(`[local-cpu-sampler] ${phase} failed: ${msg}`);
}

// Call when a local model call starts. Returns null when disabled, otherwise a sample
// object (ok:false if the pid or stat read failed; the error is reported here, once).
function startCallSample(opts = {}) {
  if (!isSamplerEnabled()) return null;
  const procRoot = opts.procRoot || PROC_ROOT;
  const clkTck = opts.clkTck;
  try {
    const pid = findLlamaPid(procRoot);
    if (pid == null) throw new Error('no llama-server process found');
    const startTicks = parseStatLine(readStatLine(procRoot, pid));
    if (startTicks == null) throw new Error(`malformed stat line for pid ${pid}`);
    return { ok: true, pid, procRoot, clkTck, startTicks };
  } catch (err) {
    pidCache.delete(procRoot); // a stale cached pid must not stick
    reportError('start', err);
    return { ok: false };
  }
}

// Call when the local model call ends. Token counts come from the Ollama response:
// response.eval_count and response.prompt_eval_count.
function endCallSample(response, sample) {
  if (!isSamplerEnabled()) return null;
  if (!sample || sample.ok !== true) return nullRecord(); // start already reported
  try {
    const stat = readStatLine(sample.procRoot, sample.pid);
    const endTicks = parseStatLine(stat);
    if (endTicks == null) throw new Error(`malformed stat line for pid ${sample.pid}`);
    const delta = endTicks - sample.startTicks;
    if (delta < 0) throw new Error(`cpu ticks went backwards for pid ${sample.pid}`);
    return {
      pid: sample.pid,
      cpuSeconds: ticksToSeconds(delta, sample.clkTck),
      threads: parseThreads(stat),
      evalCount: numOrNull(response && response.eval_count),
      promptEvalCount: numOrNull(response && response.prompt_eval_count),
    };
  } catch (err) {
    pidCache.delete(sample.procRoot);
    reportError('end', err);
    return nullRecord();
  }
}

function isPidCacheEmptyForTests() {
  return pidCache.size === 0;
}

function resetPidCacheForTests() {
  pidCache.clear();
  cachedClkTck = null;
}

module.exports = {
  parseStatLine,
  parseThreads,
  ticksToSeconds,
  getClkTck,
  findLlamaPid,
  isSamplerEnabled,
  startCallSample,
  endCallSample,
  resetPidCacheForTests,
  isPidCacheEmptyForTests,
};
