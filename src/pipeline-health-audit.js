'use strict';

// Deterministic "detector" half of a real hygiene task source (2026-08-24, Grimmethy:
// "that going looking needs to be an automated process. A task that happens just like
// any other hygiene task") -- automates the live-system investigation this session did
// by hand (queue throughput, daemon process health, GPU lock state, recent error-log
// signatures) that found three real incidents in one sitting: a structurally-broken
// model profile silently failing every draft of one task type, a stray bash syntax
// error masking a retry-limit check, and orphaned zombie processes holding the GPU lock
// indefinitely. None of those were visible from queue counts alone -- the queue looked
// "big but healthy" the whole time.
//
// Mirrors pipeline-self-audit.js's own shape: detect-only, never edits pipeline code or
// touches queue/ files directly -- task-sources.js's nextPipelineHealthAuditTask() wraps
// this into a real adhoc task (same harness-grounded draft -> review -> apply path every
// other adhoc fix goes through) only when something actually looks wrong. A clean run
// produces zero anomalies and files nothing, same "silently no-op when healthy"
// discipline pipeline_self_audit/staleness_audit already follow.
//
// THROUGHPUT_STALL is the headline signal (exactly what tipped this session off): real
// pending work exists, daemons report themselves running, but nothing has actually
// completed in the check window. The other signals (duplicate daemon instances, a GPU
// lock held with no corresponding "working" heartbeat, known error-log signatures) are
// supplementary evidence folded into the SAME filed task rather than separate triggers
// of their own -- a human/local-model investigating "why did throughput stop" needs all of
// this at once, not four separate half-informed tasks.

const fs = require('fs');
const path = require('path');
const os = require('os');
const childProcess = require('child_process'); // execFileSync looked up at call time so tests can stub `ps`
const { hasLiveWorkerAncestor } = require('./dead-process-check.js');
const { getLanes } = require('./lanes.js');

const CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly -- matches system-report.js's own hourly period, a natural fit since "completions in the last hour" IS the window this checks.
const THROUGHPUT_WINDOW_MS = 60 * 60 * 1000;

// Every long-running daemon this pipeline expects, and the pattern that identifies it in a
// process list. One worker daemon per lane (src/lanes.js -- worker-3090, worker-p40, ...), plus the
// watchdog and reviewer. `(?![\w-])` anchors a lane id so one id never matches another that merely
// starts with it (a hyphen is itself a non-word character, so `\b` alone would not do).
function expectedDaemons() {
  const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [
    ...getLanes().map((l) => ({ name: l.id, pattern: new RegExp(`local-worker\\.sh ${escapeRe(l.id)}(?![\\w-])`) })),
    { name: 'queue-watchdog', pattern: /queue-watcher\.sh/ },
    { name: 'reviewer', pattern: /review-runner\.sh/ },
  ];
}

// Same known-bad-signature shape as pipeline-self-audit.js's REASON_CATEGORIES, but over
// recent LOG lines instead of blockedReason text -- both real incidents caught live this
// session left a distinctive trace here before either ever produced a single blocked task.
const LOG_ERROR_SIGNATURES = [
  { key: 'ansi-color-broke-numeric-test', pattern: /operand expected/i },
  { key: 'ollama-model-config-mismatch', pattern: /does not support thinking/i },
  { key: 'ollama-request-timeout', pattern: /Ollama request timed out/i },
];

function schedulePath(instancesDir) {
  return path.join(instancesDir, '.health-audit-schedule.json');
}

function isDue(instancesDir, now = new Date()) {
  let schedule;
  try {
    schedule = JSON.parse(fs.readFileSync(schedulePath(instancesDir), 'utf8'));
  } catch {
    return true; // never checked before -- due immediately.
  }
  const last = schedule.lastCheckedAt;
  if (!last) return true;
  return now.getTime() - new Date(last).getTime() >= CHECK_INTERVAL_MS;
}

function markChecked(instancesDir, now = new Date()) {
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.writeFileSync(schedulePath(instancesDir), JSON.stringify({ lastCheckedAt: now.toISOString() }, null, 2));
}

function countRecentCompletions(pipelineDir, now, windowMs) {
  const doneDir = path.join(pipelineDir, 'queue', 'done');
  let names;
  try {
    names = fs.readdirSync(doneDir).filter((f) => f.endsWith('.json'));
  } catch (err) {
    // Same ENOENT-vs-everything-else split as the sibling countPending just below
    // (AC-57): a missing queue/done/ (fresh pipeline, nothing shipped yet) is genuinely
    // 0 completions, but any OTHER error -- permission denied, a bad mount, disk I/O --
    // silently read as the same "0" and looked exactly like a healthy, quiet pipeline to
    // checkPipelineHealth's own THROUGHPUT_STALL check, which only fires on
    // recentCompletions === 0. That's the one signal this whole audit exists to catch;
    // masking the read failure behind the same 0 a real stall produces defeats it.
    if (err.code === 'ENOENT') return 0;
    console.error(`countRecentCompletions: failed to read ${doneDir}: ${err.message}`);
    throw err;
  }
  const cutoff = now.getTime() - windowMs;
  let count = 0;
  for (const name of names) {
    try {
      if (fs.statSync(path.join(doneDir, name)).mtimeMs >= cutoff) count++;
    } catch { /* file vanished mid-scan -- doesn't count either way */ }
  }
  return count;
}

function countPending(pipelineDir) {
  try {
    return fs.readdirSync(path.join(pipelineDir, 'queue', 'pending')).filter((f) => f.endsWith('.json')).length;
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    console.error(`countPending: failed to read pending queue for ${pipelineDir}: ${err.message}`);
    throw err;
  }
}

function listProcesses() {
  const out = childProcess.execFileSync('ps', ['-eo', 'pid,ppid,cmd', '--no-headers'], { encoding: 'utf8' });
  return out.split('\n').map((line) => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] } : null;
  }).filter(Boolean);
}

// 2026-09-18 (brain-dump bd-1789702787675 follow-up, Grimmethy: "I can't tell you how
// many times I've had you report this issue to me"): this used to count every `ps` line
// matching a daemon's pattern, with no regard for WHOSE child each match was. Each daemon
// script's own loop body forks plain bash subshells during a normal tick (command
// substitution, a piped `while read`, etc.) -- bash never re-execs on a fork, so
// /proc/<subshell-pid>/cmdline is byte-identical to its parent's, including the daemon's
// own script name and args. Confirmed live: every "N processes running simultaneously"
// finding this month traced back to exactly this -- the "extra" pid's PPid was always the
// SAME daemon's own long-lived pid, never an independent second instance, confirmed
// against instances/<id>.json's single, stable daemonPid the whole time. This is the exact
// ancestor-chain gotcha dead-process-check.js's own orphan detector already had to solve
// (findOrphanedModelCallProcesses / hasLiveWorkerAncestor, see that function's header for
// the three-pass incident history) -- reusing it here instead of re-deriving it, since the
// underlying process-tree quirk is identical.
//
// A match now counts as a genuine SEPARATE daemon instance only when no ancestor in its
// ppid chain is ALSO a match for the same pattern -- a matched process nested under
// another match is that daemon's own subshell fork, not a second instance.
function daemonRoots(ps, pattern) {
  const matches = ps.filter((p) => pattern.test(p.cmd));
  if (matches.length <= 1) return matches;
  const matchPids = new Set(matches.map((m) => m.pid));
  const pidToPpid = new Map(ps.map((p) => [p.pid, p.ppid]));
  return matches.filter((m) => !hasLiveWorkerAncestor(m.ppid, pidToPpid, matchPids));
}

function checkDaemonCounts(ps) {
  const findings = [];
  for (const daemon of expectedDaemons()) {
    const roots = daemonRoots(ps, daemon.pattern);
    if (roots.length === 0) findings.push(`${daemon.name}: no process found (dead-process-check.js should restart this on its own next tick, but it's absent right now)`);
    else if (roots.length > 1) findings.push(`${daemon.name}: ${roots.length} processes running simultaneously (pids ${roots.map((m) => m.pid).join(', ')}) -- should only ever be one`);
  }
  return findings;
}

function checkOrphanedModelCalls(ps) {
  return ps.filter((p) => p.ppid === 1 && /\blocal-draft\.js\b/.test(p.cmd));
}

// Upper bound on how much of each log file is read. A whole-file read of a large, growing
// log (queue-watchdog.log hit this) throws ERR_STRING_TOO_LONG and the file goes unscanned.
const LOG_TAIL_MAX_BYTES = 1024 * 1024;

// Reads only the last `maxBytes` of a file. Returns the decoded text and how many leading
// bytes were skipped (0 when the whole file fit).
function readLogTail(filePath, maxBytes) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return { text: buf.subarray(0, read).toString('utf8'), skippedBytes: start };
  } finally {
    fs.closeSync(fd);
  }
}

function tailLogErrorSignatures(logDir, lines = 200, maxBytes = LOG_TAIL_MAX_BYTES) {
  const findings = [];
  let names;
  try {
    names = fs.readdirSync(logDir).filter((f) => f.endsWith('.log'));
  } catch (err) {
    console.error(`tailLogErrorSignatures: failed to read logDir "${logDir}": ${err.message} (${err.code || 'unknown'})`);
    findings.push(`logDir "${logDir}" unreadable: ${err.message} (${err.code || 'unknown'})`);
    return findings;
  }
  for (const name of names) {
    let content;
    let skippedBytes = 0;
    try {
      ({ text: content, skippedBytes } = readLogTail(path.join(logDir, name), maxBytes));
    } catch (err) {
      console.warn(`tailLogErrorSignatures: failed to read "${name}": ${err.message} (${err.code || 'unknown'})`);
      findings.push(`${name}: unreadable (${err.message} ${err.code || 'unknown'})`);
      continue;
    }
    if (skippedBytes > 0) findings.push(`${name}: tail read, ${skippedBytes} bytes skipped (file exceeds ${maxBytes} bytes; only the last ${maxBytes} bytes were scanned)`);
    let recentLines = content.split('\n');
    // The first segment may be a partial line (the window started mid-line). It is still
    // scanned: a match in its visible text is real evidence, so it is not dropped.
    recentLines = recentLines.slice(-lines);
    for (const sig of LOG_ERROR_SIGNATURES) {
      const hitCount = recentLines.filter((l) => sig.pattern.test(l)).length;
      if (hitCount > 0) findings.push(`${name}: ${hitCount} recent line(s) matching "${sig.key}"`);
    }
  }
  return findings;
}

/**
 * Runs the full deterministic check. Returns { anomalies: string[], evidence: object } --
 * anomalies is empty when nothing looks wrong (the common, expected case).
 */
function checkPipelineHealth({ pipelineDir, instancesDir, logDir, now = new Date(), listProcessesFn = listProcesses } = {}) {
  const recentCompletions = countRecentCompletions(pipelineDir, now, THROUGHPUT_WINDOW_MS);
  const pending = countPending(pipelineDir);

  let ps = [];
  try {
    ps = listProcessesFn();
  } catch { /* best-effort -- process-derived checks just come back empty below */ }

  const daemonFindings = checkDaemonCounts(ps);
  const orphans = checkOrphanedModelCalls(ps);
  const logFindings = tailLogErrorSignatures(logDir);

  const anomalies = [];
  // The headline signal: real work is waiting, but nothing has finished in a full hour.
  // A quiet pipeline with an empty pending/ is NOT an anomaly -- there's simply nothing
  // to do; this only fires when there's a real backlog not being worked through.
  if (recentCompletions === 0 && pending > 5) {
    anomalies.push(`Zero tasks completed in the last hour despite ${pending} pending -- throughput has stalled.`);
  }
  if (daemonFindings.length > 0) anomalies.push(...daemonFindings);
  if (orphans.length > 0) anomalies.push(`${orphans.length} orphaned model-call process(es) still running (ppid=1) -- should have been caught by dead-process-check.js's own kill-orphan action; if you're seeing this, that mechanism itself may need attention.`);
  if (logFindings.length > 0) anomalies.push(...logFindings);

  return {
    anomalies,
    evidence: { recentCompletions, pending, daemonFindings, orphanPids: orphans.map((o) => o.pid), logFindings },
  };
}

// 2026-09-18 (pipeline hardening -- confirmed live: 66 near-identical pipeline_health_audit
// tasks piled up in queue/pending/ over 3 days because nothing ever checked whether a
// still-true anomaly was already reported. isDue()/markChecked() above only stop the SAME
// tick from re-filing within the hour -- the NEXT hourly check, if the underlying
// condition is still true, files a brand-new Date.now()-keyed task with no memory of the
// last one at all). The volatile parts of an anomaly string (specific pids, specific
// pending/backlog counts) differ every single time even when the underlying anomaly TYPE
// is identical, so a literal string comparison would never catch a repeat -- this strips
// them to a stable signature instead.
function anomalySignature(anomaly) {
  return String(anomaly || '')
    .replace(/\(pids [^)]*\)/g, '(pids ...)')
    .replace(/\d+/g, '#');
}

function anomalySignatureSet(anomalies) {
  return new Set((anomalies || []).map(anomalySignature));
}

// True when two anomaly lists reduce to the exact same set of signatures -- i.e. an
// existing pending task already covers every anomaly type the new check just found (and
// nothing else), so filing a fresh task would be a pure duplicate. Deliberately an exact
// set match, not a fuzzy/partial one: a check that now ALSO finds a second, genuinely new
// anomaly type alongside a still-persisting old one is worth a fresh, complete report
// (the old pending task's evidence doesn't mention the new problem at all), not silently
// swallowed into the stale one.
function sameAnomalySignatures(anomalies, existingAnomalies) {
  const a = anomalySignatureSet(anomalies);
  const b = anomalySignatureSet(existingAnomalies);
  if (a.size !== b.size) return false;
  for (const sig of a) if (!b.has(sig)) return false;
  return true;
}

module.exports = {
  checkPipelineHealth, isDue, markChecked,
  countRecentCompletions, countPending, checkDaemonCounts, daemonRoots, checkOrphanedModelCalls, tailLogErrorSignatures,
  anomalySignature, sameAnomalySignatures,
  THROUGHPUT_WINDOW_MS, CHECK_INTERVAL_MS,
};
