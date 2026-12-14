'use strict';

// FF-12 (Feature Forge dispatch-queue-one-ordered-queue-...): a lane works its dispatch entry IN THAT ENTRY'S OWN PROJECT.
// scripts/local-worker.sh claims the next entry (scripts/dispatch-claim.js -> dispatchClaimNext), asks this module which registered
// pipeline the entry's project lives in, runs ONE --once tick there (the same env as borrowing: pool-projects.js --env-args) with
// AGENT_MANAGER_DISPATCH_TASK_ID set, and afterwards asks whether the task is still waiting in that project's pending/ or adhoc/.
// A task still waiting was not claimed this tick: its entry is released (dispatchRelease) so it never sits held by a lane that is
// not working it. Pure helpers plus a small CLI; no timers, no polling.
//
// CLI (one call per lane tick, exits at once):
//   node src/dispatch-tick.js --pipeline-for '<entry json>'     prints the pipelineDir of the entry's project (the lane's home included); nothing when unknown
//   node src/dispatch-tick.js --waiting <pipelineDir> <taskId>  prints pending|adhoc and exits 0 when the task still waits there, else exit 1
//   node src/dispatch-tick.js --release <taskId> <instanceId>   releases that lane's claim on the entry (dispatchRelease); prints the count
//   node src/dispatch-tick.js --freshness                       prints 'fresh <ageMs>' or 'stale <reason> <ageMs>' for the dispatch queue (FF-13)
//
// FF-13 (same Feature Forge entry): if the overseer stops refreshing the queue, lanes fall back to today's claim order. The queue is stale
// when its file is missing or unreadable, or when the overseer's last write is older than DISPATCH_QUEUE_STALE_MS (default 15 minutes).
// The overseer's last write is read from the stamp file next to the queue (dispatch-queue.stamp.json, {"writtenAt": "<ISO>"}): lanes,
// FF-11's enqueue and releases rewrite the queue file too, so its mtime alone cannot tell that the overseer stopped. Until the overseer
// writes the stamp, the queue file's mtime stands in for it (weaker: a busy lane keeps it fresh). Decided once at the start of each lane
// tick from what is on disk: no timer, no poll.

const fs = require('fs');
const path = require('path');

function real(p) {
  try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); }
}

// entry: a dispatch-queue entry ({ taskId, project: <repoRoot> }). projects: registered projects ([{ repoRoot, pipelineDir }]).
// Returns the pipelineDir of the project whose repoRoot is entry.project, or null (no project on the entry, or not registered).
function pipelineFor(entry, projects) {
  if (!entry || typeof entry.project !== 'string' || !entry.project) return null;
  if (!Array.isArray(projects)) return null;
  const want = real(entry.project);
  const hit = projects.find((p) => p && typeof p.repoRoot === 'string' && real(p.repoRoot) === want);
  return hit && typeof hit.pipelineDir === 'string' && hit.pipelineDir ? hit.pipelineDir : null;
}

// Where the task still waits to be claimed in that pipeline: 'pending', 'adhoc', or null (claimed, finished, or never there).
function waitingStage(pipelineDir, taskId) {
  if (!pipelineDir || !taskId) return null;
  for (const stage of ['pending', 'adhoc']) {
    if (fs.existsSync(path.join(pipelineDir, 'queue', stage, `${taskId}.json`))) return stage;
  }
  return null;
}

const DEFAULT_STALE_MS = 15 * 60 * 1000;

// The stale limit in ms from DISPATCH_QUEUE_STALE_MS; a missing, non-numeric or non-positive value means the default (15 minutes).
function staleLimitMs(env = process.env) {
  const v = Number(env.DISPATCH_QUEUE_STALE_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_STALE_MS;
}

// dispatch-queue.json -> dispatch-queue.stamp.json, in the same folder.
function stampPathFor(queueFile) {
  return path.join(path.dirname(queueFile), `${path.basename(queueFile).replace(/\.json$/, '')}.stamp.json`);
}

// When the overseer last wrote the queue, in epoch ms: the stamp's writtenAt when the stamp file holds a valid one, else the queue file's mtime.
function lastOverseerWriteMs(queueFile) {
  try {
    const stamp = JSON.parse(fs.readFileSync(stampPathFor(queueFile), 'utf8'));
    const t = stamp && typeof stamp.writtenAt === 'string' ? Date.parse(stamp.writtenAt) : NaN;
    if (Number.isFinite(t)) return { ms: t, source: 'stamp' };
  } catch (_) { /* no stamp yet: the queue file's mtime stands in */ }
  return { ms: fs.statSync(queueFile).mtimeMs, source: 'mtime' };
}

// { stale, reason: 'missing'|'unreadable'|'old'|null, ageMs (null when missing or unreadable), source: 'stamp'|'mtime'|null }.
function queueFreshness(queueFile, nowMs = Date.now(), limitMs = staleLimitMs()) {
  if (!queueFile || !fs.existsSync(queueFile)) return { stale: true, reason: 'missing', ageMs: null, source: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('not an array');
  } catch (_) {
    return { stale: true, reason: 'unreadable', ageMs: null, source: null };
  }
  const last = lastOverseerWriteMs(queueFile);
  const ageMs = Math.max(0, nowMs - last.ms);
  return ageMs > limitMs
    ? { stale: true, reason: 'old', ageMs, source: last.source }
    : { stale: false, reason: null, ageMs, source: last.source };
}

module.exports = { pipelineFor, waitingStage, staleLimitMs, stampPathFor, queueFreshness, DEFAULT_STALE_MS };

if (require.main === module) {
  const [flag, a, b] = process.argv.slice(2);
  if (flag === '--pipeline-for') {
    let entry = null;
    try { entry = JSON.parse(a || ''); } catch (_) { entry = null; }
    // registeredProjects() leaves out the ACTIVE project (this lane's home, AGENT_MANAGER_REPO_ROOT / AGENT_MANAGER_PIPELINE_DIR), so it is
    // put first here: most entries name the home project, and the lane works those in its own pipeline.
    const { registeredProjects } = require('./pool-projects.js');
    let projects = [];
    try { projects = registeredProjects(); } catch (_) { projects = []; }
    const home = { repoRoot: process.env.AGENT_MANAGER_REPO_ROOT, pipelineDir: process.env.AGENT_MANAGER_PIPELINE_DIR };
    if (home.repoRoot && home.pipelineDir) projects = [home, ...projects];
    const dir = pipelineFor(entry, projects);
    if (dir) process.stdout.write(`${dir}\n`);
  } else if (flag === '--waiting') {
    const stage = waitingStage(a, b);
    if (stage) process.stdout.write(`${stage}\n`);
    process.exitCode = stage ? 0 : 1;
  } else if (flag === '--release') {
    if (!a || !b) { process.stderr.write('usage: dispatch-tick.js --release <taskId> <instanceId>\n'); process.exitCode = 2; }
    else {
      try {
        const n = require('./dispatch-claim.js').dispatchRelease(a, b);
        process.stdout.write(`${n}\n`);
      } catch (err) {
        // A busy lock: the orphan release frees the entry later (ORPHAN_CLAIM_GRACE_SECONDS); never wait here.
        process.stderr.write(`dispatch-tick: release ${a}: ${err && err.message ? err.message : err}\n`);
      }
    }
  } else if (flag === '--freshness') {
    const { queuePath } = require('./dispatch-queue-store');
    const f = queueFreshness(queuePath(), Date.now(), staleLimitMs());
    process.stdout.write(f.stale ? `stale ${f.reason} ${f.ageMs === null ? '-' : Math.round(f.ageMs)}\n` : `fresh ${Math.round(f.ageMs)}\n`);
  } else {
    process.stderr.write('usage: dispatch-tick.js --pipeline-for <entry json> | --waiting <pipelineDir> <taskId> | --release <taskId> <instanceId> | --freshness\n');
    process.exitCode = 2;
  }
}
