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

module.exports = { pipelineFor, waitingStage };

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
  } else {
    process.stderr.write('usage: dispatch-tick.js --pipeline-for <entry json> | --waiting <pipelineDir> <taskId> | --release <taskId> <instanceId>\n');
    process.exitCode = 2;
  }
}
