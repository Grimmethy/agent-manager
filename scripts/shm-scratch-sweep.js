'use strict';

// CLI wrapper around shmSweep() and removeEntry() in src/shm-scratch-sweep.js. It sweeps the roots of src/scratch-rules.js sweepRoots().
// Runs once per invocation (the schedule registry decides when). No timers, no loops.
//
// Usage: node scripts/shm-scratch-sweep.js [--dry-run]
// Env overrides (used by tests): AGENT_MANAGER_SHM_ROOT, AGENT_MANAGER_SHM_LEDGER, AGENT_MANAGER_SCRATCH_ROOTS.
// Exit 1 when something could not be removed, or /dev/shm inodes are still nearly used up: the scheduler records it and tells a person.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { shmSweep, removeEntry } = require('../src/shm-scratch-sweep');
const { sweepRoots } = require('../src/scratch-rules');
const { pathsInUse, repoFolders, listedWorktrees, mountPoints } = require('../src/scratch-guards');

const REPO_ROOT = path.join(__dirname, '..');
// Error texts kept on one ledger line; errorCount holds the true number.
const MAX_ERRORS_LOGGED = 50;
const NEARLY_EXHAUSTED_RATIO = 0.01;

function defaultLedgerPath() {
  return path.join(os.homedir(), '.local', 'state', 'agent-manager', 'shm-sweep-ledger.jsonl');
}

function readInodes(root) {
  const s = fs.statfsSync(root);
  return { free: s.ffree, total: s.files };
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const roots = sweepRoots(process.env, REPO_ROOT);
  const shm = roots[0].root;
  const ledgerPath = process.env.AGENT_MANAGER_SHM_LEDGER || defaultLedgerPath();

  const timestamp = new Date().toISOString();
  const inodesBefore = readInodes(shm);
  const errors = [];
  // Without the worktree lists nothing is removed from any root.
  let worktrees = null;
  try {
    const projects = process.env.AGENT_MANAGER_PROJECTS_PATH || path.join(REPO_ROOT, 'projects.json');
    worktrees = listedWorktrees(repoFolders(projects, [REPO_ROOT]));
  } catch (err) {
    errors.push(`the git worktree lists could not be read, nothing was removed: ${err.message}`);
  }
  const inUse = pathsInUse();
  const mounts = mountPoints();

  let removed = 0;
  const report = [];
  for (const { root, match } of worktrees ? roots : []) {
    let plan;
    try {
      plan = shmSweep({ root, now: Date.now(), uid: process.getuid(), match, inUse, worktrees, mounts });
    } catch (err) {
      if (err.code !== 'ENOENT') errors.push(`${root}: ${err.message}`);
      continue;
    }
    let gone = 0;
    if (!dryRun) {
      for (const entry of plan.entries) {
        try {
          removeEntry(root, entry.path);
          gone += 1;
        } catch (err) {
          errors.push(`${entry.path}: ${err.message}`);
        }
      }
    }
    removed += gone;
    report.push({ root, planned: plan.entries.length, removed: gone, kept: plan.kept });
  }

  const inodesAfter = readInodes(shm);

  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const line = {
    timestamp,
    removed,
    inodesBefore,
    inodesAfter,
    errors: errors.slice(0, MAX_ERRORS_LOGGED),
    errorCount: errors.length,
    roots: report,
  };
  fs.appendFileSync(ledgerPath, JSON.stringify(line) + '\n');

  let code = 0;
  if (errors.length > 0) {
    process.stderr.write(`shm-sweep: ${errors.length} error(s), first: ${errors[0]}\n`);
    code = 1;
  }
  if (inodesAfter.total > 0 && inodesAfter.free / inodesAfter.total < NEARLY_EXHAUSTED_RATIO) {
    process.stderr.write(
      `shm-sweep: inodes still nearly exhausted \u2014 ${inodesAfter.free} free of ${inodesAfter.total} total\n`
    );
    code = 1;
  }

  return code;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`shm-sweep: ledger write failed: ${err.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { main };
