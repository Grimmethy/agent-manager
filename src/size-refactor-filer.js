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
//     'size-refactor-filer'). Never throws. Returns { filed, skippedOpen,
//     deferred, errors }.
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

// Contract constants for the size-refactor feature.
const CONSUMER_NAME = 'size-refactor';
const STATE_FILE = 'size-refactor-filer-state.json';
const MODE_ENV = 'AGENT_MANAGER_SIZE_REFACTOR';
const DEFAULT_MODE = 'dry-run';
const DEFAULT_MAX_NEW = 5;

// Resolve the active mode from AGENT_MANAGER_SIZE_REFACTOR.
// Returns one of 'off', 'dry-run', 'on'; defaults to 'dry-run' if the env var
// is unset, empty, or invalid (not in the allowed set).
function resolveMode(env) {
  const allowed = new Set(['off', 'dry-run', 'on']);
  const raw = (env && env[MODE_ENV]) || process.env[MODE_ENV];
  const value = (raw && String(raw).trim().toLowerCase()) || DEFAULT_MODE;
  if (!allowed.has(value)) return DEFAULT_MODE;
  return value;
}

// Resolve the state file path inside a pipeline directory.
function stateFilePath(pipelineDir) {
  return path.join(pipelineDir, STATE_FILE);
}

// Read the state file at pipelineDir/STATE_FILE. Returns { taskHistory: [] } on
// missing/unreadable file (warns to stderr, never throws).
function readStateFile(pipelineDir) {
  const file = stateFilePath(pipelineDir);
  try {
    const data = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(data);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.taskHistory)) {
      return parsed;
    }
    return { taskHistory: [] };
  } catch (e) {
    process.stderr.write(`size-refactor-filer: cannot read state file ${file}: ${e.message}\n`);
    return { taskHistory: [] };
  }
}

// Write the state file at pipelineDir/STATE_FILE using atomic-ish write (temp + rename).
// Creates the directory if missing. Never throws.
function writeStateFile(pipelineDir, state) {
  try {
    fs.mkdirSync(pipelineDir, { recursive: true });
  } catch (_) { /* ignore */ }
  const file = stateFilePath(pipelineDir);
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    process.stderr.write(`size-refactor-filer: cannot write state file ${file}: ${e.message}\n`);
  }
}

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
        if (task) tasks.push({ ...task, state });
      }
    } catch (_) { /* directory missing or unreadable */ }
  }
  return tasks;
}

// File refactor tasks. Never throws.
// Returns { filed, skipped, wouldFile, errors, mode }.
//   filed: tasks actually filed (mode 'on', not dry-run).
//   skipped: tasks skipped by state-file dedup (already tracked as 'filed').
//   wouldFile: tasks held back by maxNew limit or by mode 'off'/'dry-run'.
//   errors: any errors encountered.
//   mode: the resolved mode ('off', 'dry-run', or 'on').
async function fileRefactorTasks({ offenders, pipelineDir, dryRun = true, maxNew = 5 }) {
  const result = { filed: [], skipped: [], wouldFile: [], errors: [], mode: resolveMode() };

  try {
    const openTasks = readOpenTasks(pipelineDir);
    const tasks = decide(offenders, openTasks);

    // Split by state-file dedup: skipped (already filed) vs candidates.
    const state = readStateFile(pipelineDir);
    const taskHistory = state.taskHistory || [];
    const candidates = [];
    for (const task of tasks) {
      const isAlreadyFiled = taskHistory.some(
        (entry) =>
          entry.marker === CONSUMER_NAME &&
          entry.filePath === task.file &&
          entry.status === 'filed'
      );
      if (isAlreadyFiled) {
        result.skipped.push(task);
      } else {
        candidates.push(task);
      }
    }

    // Enforce maxNew: first maxNew go to filed/wouldFile, rest go to wouldFile.
    let filedCount = 0;
    for (const task of candidates) {
      if (filedCount >= maxNew) {
        result.wouldFile.push(task);
        continue;
      }

      if (result.mode === 'off' || dryRun) {
        result.wouldFile.push(task);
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
        result.errors.push({ file: task.file, error: e.message });
      }
    }
  } catch (e) {
    result.errors.push({ error: e.message });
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
  const maxNew = maxNewIdx >= 0 ? Number(argv[maxNewIdx + 1]) || DEFAULT_MAX_NEW : DEFAULT_MAX_NEW;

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
  const mode = resolveMode();
  const dryRun = mode === 'off' || (mode === 'dry-run' && !apply);
  fileRefactorTasks({ offenders, pipelineDir, dryRun, maxNew }).then((result) => {
    console.log(JSON.stringify(result, null, 2));
  }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = {
  CONSUMER_NAME,
  STATE_FILE,
  MODE_ENV,
  DEFAULT_MODE,
  DEFAULT_MAX_NEW,
  decide,
  fileRefactorTasks,
  buildRawText,
  OPEN_STATES,
  resolveMode,
  readStateFile,
  writeStateFile,
};
