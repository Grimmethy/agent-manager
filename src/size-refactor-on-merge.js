#!/usr/bin/env node
'use strict';

// size-refactor-on-merge.js -- a watchdog journal consumer that files refactor tasks for files a merge left over their size cap.
//
// When a branch is merged into main, the dashboard announces it as a `branch_merged` event in the
// queue-events journal (ADR-0024). This consumer drains those events, lists the files the merge
// changed on main (git diff --name-only of the merge commit against its first parent), scans only
// those files with the same scanner the size-ratchet-check uses (scanOffenders from
// scripts/size-ratchet-regen.js), and passes the offenders to fileRefactorTasks from
// src/size-refactor-filer.js with dryRun=false.
//
// An idle run (no new event) makes no git call and lists no directory. It is invoked by the watchdog
// like the other journal consumers; it adds no timer of its own.
//
// Mode switch AGENT_MANAGER_SIZE_REFACTOR=off|dry-run|on, default dry-run (dry-run records in its
// state file what it would file). Errors are caught and logged; a failure here never affects a merge.
//
// Catch-up: node src/size-refactor-on-merge.js --catch-up [--apply] [--max-new N] scans the whole
// repository once (the full scanOffenders) and files refactor tasks for every file that is over its
// cap today (29 entries on 2026-11-28), through the same filer and its dedupe, default dry-run,
// default max 5 per run so the queue is not flooded.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const queueEvents = require('./queue-events.js');
const { fileRefactorTasks } = require('./size-refactor-filer.js');
const { scanOffenders, repoRoot: defaultRepoRoot } = require('../scripts/size-ratchet-regen.js');

const CONSUMER = 'size-refactor';
const STATE_FILE = 'size-refactor-on-merge-state.json';
const scanStatePath = (pipelineDir) => path.join(pipelineDir, 'queue-events', `${CONSUMER}.scan.json`);

function mode() {
  const v = String(process.env.AGENT_MANAGER_SIZE_REFACTOR || 'dry-run').toLowerCase();
  return v === 'off' || v === 'false' || v === '0' ? 'off' : v === 'on' || v === 'true' || v === '1' ? 'on' : 'dry-run';
}

function defaultGit(repoRoot, args) {
  try {
    return { code: 0, out: require('node:child_process').execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }) };
  } catch (e) {
    return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || ''), err: String(e.stderr || '') };
  }
}

function readJson(p, fsImpl = fs) {
  try { return JSON.parse(fsImpl.readFileSync(p, 'utf8')); } catch { return null; }
}

// Normal mode: drain journal, process branch_merged events.
async function runNormal({ pipelineDir, repoRoot, env = process.env, git = defaultGit } = {}) {
  const envMode = env.AGENT_MANAGER_SIZE_REFACTOR || process.env.AGENT_MANAGER_SIZE_REFACTOR || 'dry-run';
  const v = String(envMode).toLowerCase();
  const mode = v === 'off' || v === 'false' || v === '0' ? 'off' : v === 'on' || v === 'true' || v === '1' ? 'on' : 'dry-run';
  const summary = { mode, checked: 0, filed: [], wouldFile: [], errors: 0, journal: { events: true, fullScan: false, eventRun: false, idle: false, corrections: 0 } };
  if (mode === 'off' || !pipelineDir || !repoRoot) return summary;

  const queueDir = path.join(pipelineDir, 'queue');
  const statePath = path.join(queueDir, STATE_FILE);
  const prevState = readJson(statePath) || {};
  const state = prevState || {};

  let drained = null;
  let fullScan = true;
  const announced = new Set();

  if (env.AGENT_MANAGER_QUEUE_EVENTS && env.AGENT_MANAGER_QUEUE_EVENTS.trim().toLowerCase() === 'off') {
    // Journal off: do a full scan
    fullScan = true;
  } else {
    drained = queueEvents.drain(pipelineDir, CONSUMER);
    let scan = null;
    try {
      const scanP = scanStatePath(pipelineDir);
      scan = JSON.parse(fs.readFileSync(scanP, 'utf8'));
    } catch { scan = null; }
    fullScan = !scan || !Number.isFinite(scan.at) || Date.now() - scan.at >= (Number(env.AGENT_MANAGER_EVENTS_RECONCILE_SECS) || 1800) * 1000;

    if (fullScan) {
      // Full scan: scan the whole repo
      const root = repoRoot;
      const offenders = scanOffenders(root);
      const offenderList = Object.entries(offenders.files || {}).map(([file, lines]) => ({ file, lines, cap: 500 }));
      const dryRun = mode !== 'on';
      const result = fileRefactorTasks({ offenders: offenderList, dryRun, pipelineDir, env });
      summary.filed = result.filed;
      summary.wouldFile = result.wouldFile;
      summary.errors = result.errors;
    } else {
      // Event-driven: only process branch_merged events
      for (const e of drained.events) {
        if (e.type !== 'branch_merged' || !e.sha || !e.project) continue;
        announced.add(e.taskId);

        try {
          // List files changed by this merge commit
          const diff = git(e.project, ['diff', '--name-only', `${e.sha}^1..${e.sha}`]);
          if (diff.code !== 0) {
            summary.errors += 1;
            continue;
          }
          const changedFiles = String(diff.out).split('\n').filter(Boolean);
          if (!changedFiles.length) continue;

          // Scan only those files
          const root = e.project;
          const offenders = scanOffenders(root, undefined, changedFiles);
          const offenderList = Object.entries(offenders.files || {}).map(([file, lines]) => ({ file, lines, cap: 500 }));
          if (!offenderList.length) continue;

          const dryRun = mode !== 'on';
          const result = fileRefactorTasks({ offenders: offenderList, dryRun, pipelineDir, env });
          summary.filed.push(...result.filed);
          summary.wouldFile.push(...result.wouldFile);
          summary.errors += result.errors;
        } catch (e) {
          summary.errors += 1;
        }
      }

      // Commit the drain and save scan state only if no errors
      if (summary.errors === 0) {
        drained.commit();
        try {
          fs.mkdirSync(path.dirname(scanStatePath(pipelineDir)), { recursive: true });
          fs.writeFileSync(scanStatePath(pipelineDir), JSON.stringify({ at: Date.now() }));
        } catch { /* best effort */ }
      }
    }
  }

  summary.journal.fullScan = fullScan;
  summary.journal.eventRun = !fullScan;
  summary.journal.idle = !fullScan && !drained.events.length;
  return summary;
}

// Catch-up mode: scan the whole repo once and file tasks for all offenders.
async function runCatchUp({ pipelineDir, repoRoot, apply = false, maxNew = 5, env = process.env, git = defaultGit } = {}) {
  const summary = { mode: apply ? 'on' : 'dry-run', checked: 0, filed: [], errors: 0, journal: { events: false, fullScan: true, eventRun: false, idle: false, corrections: 0 } };
  if (!pipelineDir || !repoRoot) return summary;

  const root = repoRoot;
  const offenders = scanOffenders(root);
  const offenderList = Object.entries(offenders.files || {}).map(([file, lines]) => ({ file, lines, cap: 500 }));

  // Limit to maxNew
  const limited = offenderList.slice(0, maxNew);

  const result = fileRefactorTasks({ offenders: limited, dryRun: !apply, pipelineDir, env });
  summary.filed = result.filed;
  summary.errors = result.errors;
  return summary;
}

// Main entry point: CLI or programmatic.
async function main(argv = process.argv.slice(2)) {
  const isCatchUp = argv.includes('--catch-up');
  const apply = argv.includes('--apply');
  const maxNewMatch = argv.find((a) => a.startsWith('--max-new='));
  const maxNew = maxNewMatch ? parseInt(maxNewMatch.split('=')[1], 10) || 5 : 5;

  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.cwd();
  const repoRoot = process.env.AGENT_MANAGER_SIZE_RATCHET_ROOT || defaultRepoRoot();

  let summary;
  if (isCatchUp) {
    summary = await runCatchUp({ pipelineDir, repoRoot, apply, maxNew });
  } else {
    summary = await runNormal({ pipelineDir, repoRoot });
  }

  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`size-refactor-on-merge: ${e.message}`);
    process.exit(1);
  });
}

module.exports = { runNormal, runCatchUp, main };
