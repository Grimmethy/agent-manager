// Shared worker status helpers: fmtAge, statusBadgeClass, statusLabel. Moved byte for byte out of workers-tab.js (HUB0323 piece W-A4a) so the Workers Graph view can use the same age and badge rules as the cards.
// A plain global <script> holding only declarations, loaded by index.html directly BEFORE workers-tab.js; the guarded export below lets `node --test` require it.

function fmtAge(sec) {
  if (sec == null) return '?';
  if (sec < 60) return sec + 's';
  if (sec < 3600) return Math.round(sec / 60) + 'm';
  return Math.round(sec / 3600) + 'h';
}

function statusBadgeClass(status, stale) {
  if (stale) return 'bad';
  if (status === 'offline') return 'idle';
  if (status === 'working' || status === 'checking') return 'ok';
  if (status === 'idle') return 'idle';
  // 'queued' (2026-08-19): a claimed task waiting its turn behind another lane at the
  // single-flight lock (agent-manager-common.sh's acquire_single_flight_lock) -- amber,
  // same as the generic 'warn' fallback below, but named explicitly so it reads as a
  // deliberate third state (green=actively running, amber=waiting its turn, gray=idle)
  // rather than falling through by accident.
  if (status === 'queued') return 'warn';
  // 'paused' / 'warming' (B3): the lane is yielding to a GPU session, or reloading its model after one. Amber like 'queued': deliberate, not broken.
  if (status === 'paused' || status === 'warming') return 'warn';
  return 'warn';
}

// What the badge says. Most statuses are shown as they are; the two GPU-session states say why in words.
// A paused lane says why from the heartbeat's currentPass: 'ram' is the host RAM/io hold, 'gpu-session' the GPU session; any other pass is plain 'paused'.
function statusLabel(status, pass) {
  if (status === 'paused') return pass === 'ram' ? 'paused: memory pressure' : (pass == null || pass === 'gpu-session') ? 'paused: GPU session' : 'paused';
  if (status === 'warming') return 'resuming: model warming';
  return status;
}

// What a worker card says when its heartbeat is stale: yielding when a GPU session is what stopped it, otherwise plain STALE.
function workerStaleLabel({ stale, gpuSessionActive }) {
  if (stale && gpuSessionActive) return 'yielding: GPU session';
  return 'STALE';
}

// The claim of a worker that is gone and still holds a task: null when there is nothing to flag.
// Only processAlive === false (the daemon behind the heartbeat is confirmed gone) counts as gone; a live or unknown process is not.
function strandedClaimLabel({ stale, currentTaskId, processAlive }) {
  if (stale && currentTaskId && processAlive === false) return 'worker gone: claim not released';
  return null;
}

// Site-pause info: when a lane is paused because the property forager website is in use,
// return { since, resumeAt, resumeText } so the card can show 'since HH:MM' and 'resumes 10 min after the last visit'.
// Returns null when the lane is not site-paused.
function sitePauseInfo(inst) {
  if (!inst || inst.status !== 'paused') return null;
  // A site-paused lane has siteLastVisit (ISO timestamp of when the site was last used).
  // The 10-minute rule: resumes 10 minutes after that last visit.
  const siteLastVisit = inst.siteLastVisit;
  if (!siteLastVisit) return null;
  const lastVisitMs = new Date(siteLastVisit).getTime();
  if (Number.isNaN(lastVisitMs)) return null;
  const resumeMs = lastVisitMs + 10 * 60 * 1000; // 10 minutes
  const resumeAt = new Date(resumeMs);
  const lastVisitAt = new Date(lastVisitMs);
  // Format since as HH:MM (local time)
  const sinceHm = String(lastVisitAt.getHours()).padStart(2, '0') + ':' + String(lastVisitAt.getMinutes()).padStart(2, '0');
  // Format resume time
  const resumeHm = String(resumeAt.getHours()).padStart(2, '0') + ':' + String(resumeAt.getMinutes()).padStart(2, '0');
  const resumeText = `resumes ${resumeHm} (10 min after last visit)`;
  return { since: sinceHm, resumeAt: resumeAt.toISOString(), resumeText };
}

// Badge class for site-paused lanes: distinct from manual switch-off (warn) and from GPU pause (warn).
// Uses 'site-paused' so CSS can style it differently.
function statusBadgeClass(status, stale) {
  if (stale) return 'bad';
  if (status === 'offline') return 'idle';
  if (status === 'working' || status === 'checking') return 'ok';
  if (status === 'idle') return 'idle';
  if (status === 'queued') return 'warn';
  if (status === 'paused' || status === 'warming') return 'warn';
  return 'warn';
}

// What the badge says. Most statuses are shown as they are; the two GPU-session states say why in words.
// A paused lane says why from the heartbeat's currentPass: 'ram' is the host RAM/io hold, 'gpu-session' the GPU session; any other pass is plain 'paused'.
function statusLabel(status, pass) {
  if (status === 'paused') return pass === 'ram' ? 'paused: memory pressure' : (pass == null || pass === 'gpu-session') ? 'paused: GPU session' : 'paused';
  if (status === 'warming') return 'resuming: model warming';
  return status;
}

if (typeof module !== 'undefined') module.exports = { fmtAge, statusBadgeClass, statusLabel, workerStaleLabel, strandedClaimLabel, sitePauseInfo };
