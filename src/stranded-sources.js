'use strict';

// Stranded task sources: work that waits in a pool project's queue/pending/ and is not being worked (2026-12-07).
// Live case: the owner's brain dumps 2890-2901 stayed unsorted while 765 brain_dump_sort tasks waited in pool pending/ folders. The last
// brain_dump_sort draft attempt was 2026-12-06T10:20 (worker-3090); after that the 3090 stayed on premium and managed work, the only lane whose
// taskClasses list names brain_dump_sort (worker-rx580) had been switched off since 2026-11-23, and nothing on the dashboard said so.
//
// One row per task source with pending work, of one of two kinds:
//   'no-lane'  -- no claiming lane takes the source: every lane that would is switched off, its heartbeat is stale or says 'disabled', or its
//                 taskClasses list leaves the source out (the rule is src/lanes.js laneAllowsSource: a cloud lane ignores its list, a lane
//                 without a list takes any source).
//   'stalled'  -- a claiming lane takes the source, but no draft attempt of that source is in the pipeline history for longer than the limit
//                 (STRANDED_SOURCE_STALL_HOURS, default 24) and its oldest task has waited at least that long.
// `watched` marks the sources the owner wants to hear about when stalled (STRANDED_WATCH_SOURCES, comma separated, default brain_dump_sort):
// most low-priority sources wait for days by design, so the Workers-tab banner shows every 'no-lane' row and only the watched 'stalled' rows.
// Row: { kind, source, count, oldestAgeH, lastAttemptAgeH (null when no attempt is in the history read), watched, projects, lanes }.
// strandedSources() is pure; readStrandedSources() gathers the inputs. scripts/stranded-sources.js prints the rows for the dashboard route
// GET /api/lanes/stranded-sources (python/dashboard/routes/stranded_sources.py).

const fs = require('fs');
const path = require('path');
const { getLanes, laneAllowsSource } = require('./lanes.js');
const { isDisabled } = require('./worker-switch.js');
const { listProjects } = require('./chat-projects.js');
const { STALE_HEARTBEAT_SECONDS } = require('./heartbeat-thresholds.js');

const DEFAULT_STALL_HOURS = 24;
const DEFAULT_WATCH = ['brain_dump_sort'];
const HISTORY_TAIL_BYTES = 32 * 1024 * 1024;   // the history log grows past 90 MB; the last 32 MB covered about 12 days on 2026-12-07
const HOUR_MS = 3600 * 1000;

const hours = (ms) => Math.round((ms / HOUR_MS) * 10) / 10;

// lanes: [{ id, provider, taskClasses, role }]; claiming: Set of lane ids claiming now; pending: [{ source, project, waitedMs }];
// lastAttempt: Map source -> ms of its latest draft attempt; now: ms.
function strandedSources({ lanes = [], claiming = new Set(), pending = [], lastAttempt = new Map(), now = Date.now(), stallMs = DEFAULT_STALL_HOURS * HOUR_MS, watch = DEFAULT_WATCH } = {}) {
  const workers = lanes.filter((l) => l && l.id && l.role !== 'reviewer');   // lane.reviewer means the lane ALSO runs a review daemon; it still claims drafts
  const bySource = new Map();
  for (const t of pending) {
    if (!t || typeof t.source !== 'string' || !t.source) continue;
    const g = bySource.get(t.source) || { source: t.source, count: 0, oldestMs: 0, projects: new Set() };
    g.count += 1;
    g.oldestMs = Math.max(g.oldestMs, Number(t.waitedMs) || 0);
    if (t.project) g.projects.add(t.project);
    bySource.set(t.source, g);
  }
  const rows = [];
  for (const g of bySource.values()) {
    const takers = workers.filter((l) => claiming.has(l.id) && laneAllowsSource(l, g.source)).map((l) => l.id);
    const at = lastAttempt.get(g.source);
    const sinceAttempt = Number.isFinite(at) ? now - at : null;
    let kind = null;
    if (takers.length === 0) kind = 'no-lane';
    else if (g.oldestMs >= stallMs && (sinceAttempt === null || sinceAttempt > stallMs)) kind = 'stalled';
    if (!kind) continue;
    rows.push({ kind, source: g.source, count: g.count, oldestAgeH: hours(g.oldestMs), lastAttemptAgeH: sinceAttempt === null ? null : hours(sinceAttempt),
      watched: watch.includes(g.source), projects: [...g.projects].sort(), lanes: takers });
  }
  const rank = (r) => (r.kind === 'no-lane' ? 0 : (r.watched ? 1 : 2));
  return rows.sort((a, b) => rank(a) - rank(b) || b.count - a.count);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// A lane claims now when it is not switched off or paused (src/worker-switch.js isDisabled), its heartbeat is fresh, and the heartbeat does
// not say 'disabled' (the worker's own word for "claiming nothing").
function claimingLaneIds(lanes, { instancesDir, env = process.env, now = Date.now() } = {}) {
  const out = new Set();
  for (const l of lanes) {
    if (!l || !l.id || isDisabled(l.id, env, now)) continue;
    const hb = readJson(path.join(instancesDir, `${l.id}.json`));
    const beat = hb ? Date.parse(hb.lastHeartbeat) : NaN;
    if (!Number.isFinite(beat) || now - beat > STALE_HEARTBEAT_SECONDS * 1000) continue;
    if (hb.status === 'disabled') continue;
    out.add(l.id);
  }
  return out;
}

// Every given project's queue/pending/, as [{ source, project, waitedMs }]. waitedMs counts from createdAt, else the file's mtime.
function pendingTasks({ projects, now = Date.now() } = {}) {
  const out = [];
  for (const p of projects) {
    const dir = path.join(p.pipelineDir || p.repoRoot, 'queue', 'pending');
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { continue; }
    for (const n of names) {
      const full = path.join(dir, n);
      const rec = readJson(full);
      if (!rec) continue;
      let since = Date.parse(rec.createdAt);
      if (!Number.isFinite(since)) { try { since = fs.statSync(full).mtimeMs; } catch { continue; } }
      out.push({ source: rec.source, project: p.label || p.repoRoot, waitedMs: Math.max(0, now - since) });
    }
  }
  return out;
}

// The latest draft attempt per source from the pipeline history log ({"type":"attempt","source":...,"at":...} lines), reading only its tail.
function lastAttemptBySource(historyPath, { tailBytes = HISTORY_TAIL_BYTES } = {}) {
  const out = new Map();
  let text = '';
  try {
    const size = fs.statSync(historyPath).size;
    const start = Math.max(0, size - tailBytes);
    const fd = fs.openSync(historyPath, 'r');
    try { const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); text = buf.toString('utf8'); } finally { fs.closeSync(fd); }
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);   // drop the partial first line
  } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"attempt"')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const at = Date.parse(e.at);
    if (typeof e.source !== 'string' || !Number.isFinite(at)) continue;
    if (!(out.get(e.source) >= at)) out.set(e.source, at);
  }
  return out;
}

function readStrandedSources({ env = process.env, now = Date.now() } = {}) {
  const repo = path.resolve(__dirname, '..');
  const pipelineDir = env.AGENT_MANAGER_PIPELINE_DIR || env.AGENT_MANAGER_REPO_ROOT || repo;
  const instancesDir = env.AGENT_MANAGER_INSTANCES_DIR || path.join(pipelineDir, 'instances');
  const lanes = getLanes(env);
  const projects = listProjects({}).filter((p) => p.pool || p.active);
  const h = Number(env.STRANDED_SOURCE_STALL_HOURS);
  const watch = String(env.STRANDED_WATCH_SOURCES || DEFAULT_WATCH.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  return strandedSources({
    lanes, claiming: claimingLaneIds(lanes, { instancesDir, env, now }), pending: pendingTasks({ projects, now }),
    lastAttempt: lastAttemptBySource(path.join(instancesDir, 'pipeline-history.log')), now,
    stallMs: (Number.isFinite(h) && h > 0 ? h : DEFAULT_STALL_HOURS) * HOUR_MS, watch,
  });
}

module.exports = { strandedSources, claimingLaneIds, pendingTasks, lastAttemptBySource, readStrandedSources, DEFAULT_STALL_HOURS, DEFAULT_WATCH };
