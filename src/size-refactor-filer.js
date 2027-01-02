#!/usr/bin/env node
'use strict';

// File a deduped refactor task for every source file that grew past its size cap.
//
// Two parts:
//   decide(offenders, openTasks) -> [{ file, marker, title, rawText }]
//     Pure. One task per over-cap file. Dedupes against open tasks by marker.
//     Builds a self-contained rawText for a local model: WHY / WANTED / ACCEPTANCE.
//
//   fileRefactorTasks({ offenders, pipelineDir, dryRun, maxNew })
//     Reads open tasks via the queue cache, calls decide, files each with
//     queueAdhocTask (domain adhoc, source manual, NOT premium, raisedFrom
//     'size-refactor-filer'). Never throws. Returns { filed, skipped,
//     wouldFile, errors, mode }.
//
// CLI:
//   node src/size-refactor-filer.js --base <git ref> [--apply] [--max-new N]
//     Gets the offenders itself from scripts/size-ratchet-check.js and
//     scripts/size-ratchet-regen.js (no JSON file from the check). Prints the
//     result as JSON.

const fs = require('node:fs');
const path = require('node:path');
const { checkRatchet, changedFiles } = require('../scripts/size-ratchet-check.js');
const { scanOffenders, allowlistPath, repoRoot } = require('../scripts/size-ratchet-regen.js');
const { getConfig } = require('./config.js');
const { openQueueCache, readTaskCached, SCAN_DIRS } = require('./queue-cache.js');
const { queueAdhocTask } = require('./queue-adhoc-task.js');

// States that count as "open" for dedup purposes.
const OPEN_STATES = new Set([
  'adhoc', 'pending', 'drafting', 'review', 'approved', 'awaiting-confirm',
  'blocked', 'needs-clarification', 'coordinating',
]);

// Marker prefix used to detect an existing task for the same file.
const MARKER_PREFIX = '[size-refactor:';
const MARKER_SUFFIX = ']';

// Build the self-contained rawText for one file: WHY / WANTED / ACCEPTANCE.
function buildRawText(file, offendersForFile) {
  const lines = [];
  // WHY
  lines.push('WHY');
  lines.push(`The file ${file} is over its size cap(s):`);
  if (offendersForFile.files && Object.keys(offendersForFile.files).length > 0) {
    for (const [key, count] of Object.entries(offendersForFile.files)) {
      lines.push(`  - file ${key}: ${count} lines`);
    }
  }
  if (offendersForFile.functions && Object.keys(offendersForFile.functions).length > 0) {
    for (const [key, count] of Object.entries(offendersForFile.functions)) {
      lines.push(`  - function ${key}: ${count} lines`);
    }
  }
  lines.push('');

  // WANTED
  lines.push('WANTED');
  lines.push(`Investigate what ${file} does, then split it into smaller modules or shorten it so every listed entry is at or below its cap. Behaviour-preserving, no cap raised. When an entry shrinks, run node scripts/size-ratchet-regen.js and commit the lowered allowlist.`);
  lines.push('');

  // ACCEPTANCE
  lines.push('ACCEPTANCE');
  lines.push(`The file's existing tests pass unchanged.`);
  lines.push(`node scripts/size-ratchet-check.js --base origin/<main> lists no follow-up for the file.`);
  lines.push(`A file too large for one pass says so and the task is decomposed, one extracted module per piece.`);
  lines.push('Read docs/agents/size-ratchet.md first.');
  lines.push('');

  return lines.join('\n');
}

// Pure: group offenders by file, dedup against open tasks, build task objects.
function decide(offenders, openTasks) {
  // Group offenders by file path.
  const byFile = {};
  for (const [key, lines] of Object.entries(offenders.files || {})) {
    if (!byFile[key]) byFile[key] = { files: {}, functions: {} };
    byFile[key].files[key] = lines;
  }
  for (const [key, lines] of Object.entries(offenders.functions || {})) {
    const file = key.split('::')[0];
    if (!byFile[file]) byFile[file] = { files: {}, functions: {} };
    byFile[file].functions[key] = lines;
  }

  // Build a set of file paths already claimed by open tasks.
  const claimedFiles = new Set();
  const openMarkerPrefix = MARKER_PREFIX; // '[size-refactor:'
  const openMarkerSuffix = MARKER_SUFFIX; // ']'
  for (const task of openTasks) {
    if (task.state && !OPEN_STATES.has(task.state)) continue;
    const title = task.title || '';
    const rawText = (task.promptContext && task.promptContext.rawText) || '';
    for (const text of [title, rawText]) {
      let i = 0;
      while ((i = text.indexOf(openMarkerPrefix, i)) !== -1) {
        const start = i + openMarkerPrefix.length;
        const end = text.indexOf(openMarkerSuffix, start);
        if (end === -1) break;
        claimedFiles.add(text.slice(start, end));
        i = end + openMarkerSuffix.length;
      }
    }
  }

  // Build one task per file, skipping claimed files.
  const tasks = [];
  for (const file of Object.keys(byFile).sort()) {
    if (claimedFiles.has(file)) continue;
    const marker = MARKER_PREFIX + file + MARKER_SUFFIX;
    tasks.push({
      file,
      marker,
      title: `Refactor ${file}: bring it back under its size cap ${marker}`,
      rawText: buildRawText(file, byFile[file]),
    });
  }

  return tasks;
}

// Read all open tasks from the queue cache.
function readOpenTasks(pipelineDir) {
  const tasks = [];
  for (const state of SCAN_DIRS) {
    if (!OPEN_STATES.has(state)) continue;
    const dir = state === 'drafting'
      ? path.join(pipelineDir, 'queue', 'drafting')
      : path.join(pipelineDir, 'queue', state);
    try {
      const cache = openQueueCache(dir);
      const names = cache.names();
      for (const name of names) {
        const full = path.join(dir, name);
        const { task } = readTaskCached(cache, full);
        if (!task) {
          // The cache entry does not keep parseError, so a null task is re-checked directly.
          // A vanished file is skipped; a corrupt one halts the filer.
          try { JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) {
            if (e.code === 'ENOENT') continue;
            throw new Error(`corrupt task file ${full}: ${e.message}`);
          }
        }
        if (task) tasks.push({ ...task, state });
      }
    } catch (e) {
      // Only a missing state directory is tolerated. Any other failure (locked dir,
      // unreadable or corrupt task file) must halt the filer: a partial read of the
      // queues could make decide() file duplicate tasks.
      if (e.code === 'ENOENT') continue;
      throw e;
    }
  }
  return tasks;
}

// Read the state file from the pipeline directory.
// Returns { history: [] } if the file is missing or empty.
function readStateFile(pipelineDir) {
  const statePath = path.join(pipelineDir, 'size-refactor-filer-state.json');
  try {
    const content = fs.readFileSync(statePath, 'utf8');
    if (!content.trim()) {
      return { history: [] };
    }
    const parsed = JSON.parse(content);
    return { history: parsed.history || [] };
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { history: [] };
    }
    throw e;
  }
}

// Filter offenders by checking if their files appear in the state file history.
// Returns a Set of file paths that should be skipped (already in history with marker 'size-refactor').
function dedupeByStateFile(offenders, state) {
  const skipFiles = new Set();
  for (const entry of state.history) {
    if (entry.marker === 'size-refactor' && entry.file) {
      skipFiles.add(entry.file);
    }
  }
  return skipFiles;
}

// Resolve the mode from the AGENT_MANAGER_SIZE_REFACTOR environment variable.
// Returns 'off', 'dry-run', or 'on'. Defaults to 'dry-run' if not set or invalid.
function resolveMode() {
  const mode = process.env.AGENT_MANAGER_SIZE_REFACTOR;
  if (mode === 'off' || mode === 'dry-run' || mode === 'on') {
    return mode;
  }
  return 'dry-run';
}

// File refactor tasks. Never throws.
async function fileRefactorTasks({ offenders, pipelineDir, dryRun = true, maxNew = 5 }) {
  const result = { filed: [], skipped: [], wouldFile: [], errors: [] };
  let stage = 'readState';

  try {
    const mode = resolveMode();
    
    // If mode is 'off', skip everything
    if (mode === 'off') {
      result.mode = false;
      return result;
    }
    
    result.mode = true;
    
    const state = readStateFile(pipelineDir);
    const skipFiles = dedupeByStateFile(offenders, state);
    
    // Separate offenders into filtered (not in history) and skipped (in history)
    const filteredOffenders = { files: {}, functions: {} };
    const skippedOffenders = { files: {}, functions: {} };
    
    for (const [key, value] of Object.entries(offenders.files || {})) {
      if (skipFiles.has(key)) {
        skippedOffenders.files[key] = value;
      } else {
        filteredOffenders.files[key] = value;
      }
    }
    for (const [key, value] of Object.entries(offenders.functions || {})) {
      const file = key.split('::')[0];
      if (skipFiles.has(file)) {
        skippedOffenders.functions[key] = value;
      } else {
        if (!filteredOffenders.functions) filteredOffenders.functions = {};
        filteredOffenders.functions[key] = value;
      }
    }
    
    // Add skipped offenders to result
    for (const file of Object.keys(skippedOffenders.files)) {
      result.skipped.push({ file, reason: 'state-file-dedup' });
    }
    for (const key of Object.keys(skippedOffenders.functions)) {
      const file = key.split('::')[0];
      result.skipped.push({ file, reason: 'state-file-dedup' });
    }
    
    stage = 'readOpenTasks';
    const openTasks = readOpenTasks(pipelineDir);
    stage = 'decide';
    const tasks = decide(filteredOffenders, openTasks);
    
    // Add all tasks to wouldFile
    result.wouldFile = [...tasks];
    
    let filedCount = 0;
    for (const task of tasks) {
      if (filedCount >= maxNew) {
        continue;
      }

      if (dryRun) {
        continue;
      }

      try {
        const { getConfig } = require('./config.js');
        const { pipelineDir: pd, domainsPath } = getConfig();
        const promptContext = {
          rawText: task.rawText,
          title: task.title,
        };
        const { record } = queueAdhocTask(
          {
            title: task.title,
            promptContext,
            domain: 'adhoc',
            raisedFrom: 'size-refactor-filer',
          },
          { pipelineDir: pd, domainsPath },
        );
        result.filed.push({ ...task, id: record.id });
        filedCount++;
      } catch (e) {
        result.errors.push({ stage: 'fileTask', file: task.file, error: e.message });
      }
    }
    
    // Write state file if not in dry-run mode
    if (!dryRun) {
      const newHistory = [...state.history];
      for (const task of result.filed) {
        newHistory.push({
          file: task.file,
          marker: 'size-refactor',
          timestamp: new Date().toISOString(),
        });
      }
      for (const skip of result.skipped) {
        newHistory.push({
          file: skip.file,
          marker: 'size-refactor',
          timestamp: new Date().toISOString(),
        });
      }
      
      const statePath = path.join(pipelineDir, 'size-refactor-filer-state.json');
      fs.writeFileSync(statePath, JSON.stringify({ history: newHistory }, null, 2));
    }
  } catch (e) {
    result.errors.push({ stage, error: e.message });
    result.mode = true;
  }

  return result;
}

// CLI
if (require.main === module) {
  const argv = process.argv.slice(2);
  const baseIdx = argv.indexOf('--base');
  if (baseIdx < 0) {
    console.error('usage: node src/size-refactor-filer.js --base <git ref> [--apply] [--max-new N]');
    process.exit(1);
  }
  const base = argv[baseIdx + 1];
  const apply = argv.includes('--apply');
  const maxNewIdx = argv.indexOf('--max-new');
  const maxNew = maxNewIdx >= 0 ? Number(argv[maxNewIdx + 1]) || 5 : 5;

  const root = repoRoot();
  const changed = changedFiles(root, base);
  if (changed.error) {
    console.error(changed.error);
    process.exit(2);
  }

  let allowlist;
  try {
    allowlist = JSON.parse(fs.readFileSync(allowlistPath(), 'utf8'));
  } catch (e) {
    console.error(`cannot read the allowlist: ${e.message}`);
    process.exit(2);
  }

  const current = scanOffenders(root, undefined, changed.files);
  const problems = checkRatchet(current, allowlist);

  if (!problems.length) {
    console.log('size ratchet: no offenders');
    process.exit(0);
  }

  // Build offenders in the format decide() expects.
  const offenders = { files: {}, functions: {} };
  for (const problem of problems) {
    // Parse: "file <path> grew to <N> lines (cap <M>)" or "file <path> has <N> lines and is not on the allowlist" or "function <path>::<name> ..."
    const m = /^(file|function) (.+?)(?:\s+(?:grew to|has))\s+(\d+)/.exec(problem);
    if (!m) continue;
    const kind = m[1] === 'file' ? 'files' : 'functions';
    const key = m[2];
    const lines = Number(m[3]);
    if (kind === 'files') {
      offenders.files[key] = lines;
    } else {
      offenders.functions[key] = lines;
    }
  }

  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || path.join(__dirname, '..');
  fileRefactorTasks({ offenders, pipelineDir, dryRun: !apply, maxNew }).then((result) => {
    console.log(JSON.stringify(result, null, 2));
  }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = { decide, fileRefactorTasks, buildRawText, OPEN_STATES, readStateFile, dedupeByStateFile, resolveMode };
