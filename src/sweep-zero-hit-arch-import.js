#!/usr/bin/env node
'use strict';

// One-pass catch-up sweep: close all arch_import tasks with zero harness hits
// across blocked/ and parked/ directories. This is a one-shot trigger (no
// timers, polls, or sleep loops) -- run it once to clear the backlog.
//
// Usage:
//   node src/sweep-zero-hit-arch-import.js                    # dry run (default)
//   node src/sweep-zero-hit-arch-import.js --apply           # actually close tasks
//   node src/sweep-zero-hit-arch-import.js --pipeline-dir /path/to/pipeline
//
// Idempotent: running twice produces identical file states (second run closes 0).
// Handles missing directories gracefully (records them in missingDirs, does not throw).

const fs = require('fs');
const path = require('path');
const { hasZeroHitHarnessSearch } = require('./blocked-task-classifiers.js');
const { appendHistoryEvent } = require('./task-history.js');

const DEFAULT_DIRS = ['blocked', 'parked'];
const ZERO_HITS_REASON = 'zero harness hits - no counterpart';

/**
 * Check if a task has zero harness hits (public export for testing).
 * @param {object} task - The task data object
 * @returns {boolean}
 */
function isZeroHitArchImport(task) {
  return task.source === 'arch_import' && hasZeroHitHarnessSearch(task);
}

/**
 * Check if a task is already closed as no-op (idempotency check).
 * @param {object} task - The task data object
 * @returns {boolean}
 */
function isAlreadyNoOp(task) {
  return task.status === 'no-op' && task.metadata?.zeroHitsReason === ZERO_HITS_REASON;
}

/**
 * Close a single arch_import task with zero harness hits.
 * @param {string} filePath - Path to the task JSON file
 * @param {object} data - Parsed task data
 * @param {string} dir - The directory name (blocked/parked)
 * @returns {object} Summary of the action taken
 */
function closeTask(filePath, data, dir) {
  const originalStatus = data.status;
  const originalBytes = fs.readFileSync(filePath, 'utf8');

  // Apply the close
  data.status = 'no-op';
  data.metadata = data.metadata || {};
  data.metadata.zeroHitsReason = ZERO_HITS_REASON;
  appendHistoryEvent(data, 'no-op', ZERO_HITS_REASON);

  // Write back
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));

  return {
    taskId: data.id,
    dir,
    from: originalStatus,
    to: 'no-op',
    bytesChanged: originalBytes !== JSON.stringify(data, null, 2),
  };
}

/**
 * One-pass sweep to close all arch_import tasks with zero harness hits.
 *
 * @param {string} pipelineDir - Absolute path to the pipeline directory
 * @param {object} [options]
 * @param {string[]} [options.dirs=DEFAULT_DIRS] - Directories to sweep (default: ['blocked', 'parked'])
 * @param {boolean} [options.dryRun=false] - If true, don't modify files
 * @returns {object} Summary with counts per directory and overall
 */
function sweepZeroHitArchImport(pipelineDir, options = {}) {
  const {
    dirs = DEFAULT_DIRS,
    dryRun = false,
  } = options;

  const result = {
    totalClosed: 0,
    perDir: {},
    missingDirs: [],
    errors: 0,
  };

  for (const dir of dirs) {
    const stateDir = path.join(pipelineDir, 'queue', dir);
    const dirResult = {
      scanned: 0,
      closed: 0,
      skipped: 0,
      tasks: [],
    };

    // Check if directory exists
    let names;
    try {
      names = fs.readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if (err.code === 'ENOENT') {
        result.missingDirs.push(dir);
        continue;
      }
      // Other I/O errors are non-fatal for the sweep
      console.warn(`[sweep-zero-hit] skipping ${dir}: ${err.message}`);
      result.errors += 1;
      continue;
    }

    for (const name of names) {
      const filePath = path.join(stateDir, name);
      let data;

      try {
        data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (err) {
        console.warn(`[sweep-zero-hit] skipping unreadable file ${filePath}: ${err.message}`);
        result.errors += 1;
        continue;
      }

      dirResult.scanned += 1;

      // Skip non-arch_import tasks
      if (data.source !== 'arch_import') {
        dirResult.skipped += 1;
        continue;
      }

      // Skip tasks already closed as no-op (idempotency)
      if (isAlreadyNoOp(data)) {
        dirResult.skipped += 1;
        continue;
      }

      // Skip tasks with non-zero harness hits
      if (!hasZeroHitHarnessSearch(data)) {
        dirResult.skipped += 1;
        continue;
      }

      // This task needs to be closed
      if (dryRun) {
        dirResult.tasks.push({
          id: data.id,
          filePath,
          from: data.status,
        });
      } else {
        try {
          const closeResult = closeTask(filePath, data, dir);
          dirResult.tasks.push(closeResult);
          dirResult.closed += 1;
          result.totalClosed += 1;
        } catch (err) {
          console.error(`[sweep-zero-hit] failed to close ${filePath}: ${err.message}`);
          result.errors += 1;
        }
      }
    }

    result.perDir[dir] = dirResult;
  }

  return result;
}

// CLI entry point
if (require.main === module) {
  const args = process.argv.slice(2);
  let dryRun = true;
  let pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.cwd();

  for (const arg of args) {
    if (arg === '--apply') {
      dryRun = false;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('--pipeline-dir=')) {
      pipelineDir = arg.split('=')[1];
    } else if (arg === '--pipeline-dir') {
      pipelineDir = args[args.indexOf(arg) + 1];
    } else if (arg === '--help' || arg === '-h') {
      console.log(`
Usage: node src/sweep-zero-hit-arch-import.js [options]

One-pass catch-up sweep to close arch_import tasks with zero harness hits.

Options:
  --apply                    Actually close tasks (default is dry-run)
  --dry-run                  Show what would be closed without modifying files
  --pipeline-dir <path>      Pipeline directory to sweep (default: AGENT_MANAGER_PIPELINE_DIR or cwd)
  --help, -h                 Show this help message

Example:
  node src/sweep-zero-hit-arch-import.js --apply --pipeline-dir /path/to/pipeline
      `);
      process.exit(0);
    }
  }

  console.log(`[sweep-zero-hit] Starting ${dryRun ? 'DRY RUN' : 'APPLY'} sweep`);
  console.log(`[sweep-zero-hit] Pipeline dir: ${pipelineDir}`);
  console.log(`[sweep-zero-hit] Directories: ${DEFAULT_DIRS.join(', ')}\n`);

  const result = sweepZeroHitArchImport(pipelineDir, { dryRun });

  // Print summary
  console.log('=== Sweep Summary ===');
  console.log(`Total closed: ${result.totalClosed}`);

  if (result.missingDirs.length > 0) {
    console.log(`\nMissing directories: ${result.missingDirs.join(', ')}`);
  }

  for (const [dir, dirResult] of Object.entries(result.perDir)) {
    console.log(`\n[${dir}]`);
    console.log(`  Scanned: ${dirResult.scanned}`);
    console.log(`  Closed: ${dirResult.closed}`);
    console.log(`  Skipped: ${dirResult.skipped}`);

    if (dirResult.tasks.length > 0) {
      console.log(`  Tasks:`);
      for (const task of dirResult.tasks) {
        if (dryRun) {
          console.log(`    - ${task.id} (${task.from})`);
        } else {
          console.log(`    - ${task.id}: ${task.from} -> ${task.to}`);
        }
      }
    }
  }

  if (result.errors > 0) {
    console.log(`\nErrors: ${result.errors}`);
  }

  console.log('\n=== Done ===');

  // Exit with error code if there were errors
  if (result.errors > 0) {
    process.exit(1);
  }
}

module.exports = {
  sweepZeroHitArchImport,
  isZeroHitArchImport,
  isAlreadyNoOp,
  closeTask,
  DEFAULT_DIRS,
  ZERO_HITS_REASON,
};
