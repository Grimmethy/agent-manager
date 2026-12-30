'use strict';

// repair-infra-sort-attempts.js -- one-time idempotent repair sweep for brain-dump-sort
// entries whose sortAttempt was inflated by infrastructure failures (network timeouts,
// CI/CD flakes, environment issues) rather than real bugs.
//
// For every registered project in projects.json (de-duplicated by realpath), read its
// brain-dump.json and for each captured/unsuppressed entry with sortAttempt >= 3 whose
// recorded brain-dump-sort-<id>-aN task records (queue/blocked/ and queue/done/) ALL
// classify as infra via isInfraError, restore sortAttempt to the count of non-infra
// failures (0 if purely infra), migrate infra attempts into infraSortAttempts, and
// stamp a repairedInfraSortAttempts guard so it never repairs twice.
//
// Leaves content-burned entries untouched. Idempotent. Writes via writeJsonAtomicSync.
// Logs every touched entry to pipeline history. Never hand-edits a live file.
//
// Note: sceneforge, storyforge and inventory-plugin are pool:true in projects.json so
// idle lanes never borrow a tick from them — the owner's registry choice, do NOT
// change it.

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { appendHistoryEvent } = require('./pipeline-history.js');
const { isInfraError } = require('./blocked-task-classifiers.js');

const STATE_FILE = 'repair-infra-sort-attempts-state.json';

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function enabled() {
  return process.env.AGENT_MANAGER_REPAIR_INFRA_SORT_ATTEMPTS !== 'false';
}

// Get all registered projects from projects.json, de-duplicated by realpath of
// pipelineDir. Each entry has: pipelineDir, repoRoot, label, and optionally pool.
function getProjects() {
  const projectsPath = process.env.AGENT_MANAGER_PROJECTS_PATH;
  if (!projectsPath) return [];
  const data = readJson(projectsPath);
  if (!Array.isArray(data)) return [];
  const seen = new Set();
  const result = [];
  for (const entry of data) {
    if (!entry || typeof entry.pipelineDir !== 'string') continue;
    let real;
    try { real = fs.realpathSync(entry.pipelineDir); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    result.push(entry);
  }
  return result;
}

// Find task records in a queue dir whose ID starts with the brain-dump-sort prefix.
// The prefix is: brain-dump-sort-<entryId>-aN where N is a digit and a is a letter.
function findBrainDumpTasks(queueDir, entryId) {
  const prefix = `brain-dump-sort-${entryId}-`;
  const found = [];
  const dirs = ['blocked', 'done'];
  for (const dir of dirs) {
    const dirPath = path.join(queueDir, dir);
    let names;
    try { names = fs.readdirSync(dirPath).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const filePath = path.join(dirPath, name);
      const task = readJson(filePath);
      if (task && typeof task === 'object') {
        found.push({ task, filePath, dir });
      }
    }
  }
  return found;
}

// Check if a brain-dump entry is captured and unsuppressed.
function isCapturedUnsuppressed(entry) {
  if (!entry || typeof entry !== 'object') return false;
  // Content-burned entries are skipped entirely.
  if (entry.contentBurned) return false;
  // Suppressed entries are skipped.
  if (entry.suppressed) return false;
  return true;
}

// Get the pipeline history dir for a project.
function getHistoryDir(pipelineDir) {
  return path.join(pipelineDir, 'history');
}

// Log a touched entry to pipeline history.
function logToHistory(pipelineDir, entryId, reason) {
  const historyDir = getHistoryDir(pipelineDir);
  try {
    fs.mkdirSync(historyDir, { recursive: true });
  } catch { return; }
  const event = {
    type: 'repair-infra-sort-attempts',
    entryId,
    reason,
    timestamp: new Date().toISOString(),
  };
  const historyFile = path.join(historyDir, 'repair-infra-sort-attempts.json');
  let history;
  try {
    history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  } catch {
    history = [];
  }
  if (!Array.isArray(history)) history = [];
  history.push(event);
  try {
    fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));
  } catch { /* best effort */ }
}

// The main sweep function.
async function repairInfraSortAttempts({ pipelineDir, projects = null, now = new Date() } = {}) {
  const summary = { repaired: [], skipped: 0, projectsChecked: 0 };
  if (!enabled()) return summary;

  const projectsList = projects || getProjects();
  for (const project of projectsList) {
    const pd = project.pipelineDir;
    if (!pd) continue;
    summary.projectsChecked += 1;

    const brainDumpPath = path.join(pd, 'brain-dump.json');
    let brainDump;
    try {
      brainDump = JSON.parse(fs.readFileSync(brainDumpPath, 'utf8'));
    } catch { continue; }
    if (!brainDump || typeof brainDump !== 'object') continue;

    const queueDir = path.join(pd, 'queue');

    for (const [entryId, entry] of Object.entries(brainDump)) {
      if (!isCapturedUnsuppressed(entry)) { summary.skipped += 1; continue; }
      if (typeof entry.sortAttempt !== 'number' || entry.sortAttempt < 3) continue;
      // Idempotency guard.
      if (entry.repairedInfraSortAttempts) { summary.skipped += 1; continue; }

      const tasks = findBrainDumpTasks(queueDir, entryId);
      if (tasks.length === 0) continue;

      // Check if ALL task records classify as infra.
      const allInfra = tasks.every(({ task }) => isInfraError(task));
      if (!allInfra) continue;

      // Count non-infra failures (should be 0 if all are infra).
      const nonInfraCount = tasks.filter(({ task }) => !isInfraError(task)).length;
      const infraCount = entry.sortAttempt - nonInfraCount;

      // Apply the repair.
      entry.sortAttempt = nonInfraCount;
      entry.infraSortAttempts = (entry.infraSortAttempts || 0) + infraCount;
      entry.repairedInfraSortAttempts = true;

      // Write the updated brain-dump atomically.
      writeJsonAtomicSync(brainDumpPath, brainDump);

      // Log to pipeline history.
      logToHistory(pd, entryId, `repaired: sortAttempt ${entry.sortAttempt} (was ${entry.sortAttempt + infraCount}), migrated ${infraCount} infra attempts to infraSortAttempts`);

      summary.repaired.push({ entryId, sortAttempt: nonInfraCount, infraMigrated: infraCount });
    }
  }

  return summary;
}

module.exports = { repairInfraSortAttempts, getProjects, isInfraError };
