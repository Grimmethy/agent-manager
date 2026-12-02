'use strict';

// CLI wrapper around the pure shmSweep() planner in src/shm-scratch-sweep.js.
// Runs once per invocation (the schedule registry decides when). No timers, no loops.
//
// Usage: node scripts/shm-scratch-sweep.js [--dry-run]
// Env overrides (used by tests): AGENT_MANAGER_SHM_ROOT, AGENT_MANAGER_SHM_LEDGER.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { shmSweep, KEEP_LIST } = require('../src/shm-scratch-sweep');

const DEFAULT_ROOT = '/dev/shm';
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
  const root = process.env.AGENT_MANAGER_SHM_ROOT || DEFAULT_ROOT;
  const ledgerPath = process.env.AGENT_MANAGER_SHM_LEDGER || defaultLedgerPath();

  const timestamp = new Date().toISOString();
  const inodesBefore = readInodes(root);
  const plan = shmSweep({ root, now: Date.now(), uid: process.getuid(), keepList: KEEP_LIST });

  const errors = [];
  let removed = 0;
  if (!dryRun) {
    for (const entry of plan.entries) {
      try {
        // rmSync removes symlinks as links and never follows them.
        fs.rmSync(entry.path, { recursive: true, force: true });
        removed += 1;
      } catch (err) {
        errors.push(`${entry.path}: ${err.message}`);
      }
    }
  }

  const inodesAfter = readInodes(root);

  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const line = {
    timestamp,
    removed,
    inodesBefore,
    inodesAfter,
    errors,
  };
  fs.appendFileSync(ledgerPath, JSON.stringify(line) + '\n');

  if (inodesAfter.total > 0 && inodesAfter.free / inodesAfter.total < NEARLY_EXHAUSTED_RATIO) {
    process.stderr.write(
      `shm-sweep: inodes still nearly exhausted \u2014 ${inodesAfter.free} free of ${inodesAfter.total} total\n`
    );
  }

  return 0;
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
