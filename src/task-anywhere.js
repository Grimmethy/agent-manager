'use strict';

// Node-side port of python/dashboard/app.py's api_task_anywhere (2026-09-07, for
// local-tool-client.js's read_task/search_tasks chat tools -- see that file's own header
// on why this is a duplicate Node implementation rather than a subprocess shell-out to
// Python: this is a stable, simple, fixed-order directory search with low drift risk,
// unlike reasoningTierFor()-style business logic (live config + registered sources),
// which genuinely IS shelled out to Node from Python elsewhere in this codebase because
// reimplementing THAT twice would be risky. api_task_anywhere itself is untouched by
// this -- the dashboard's own click-through has no reason to route through Node.
//
// Precedence, mirrored exactly from api_task_anywhere (app.py:2854-2897): drafting/
// (every lane, so an actively-claimed task resolves first, the common case for an
// instance's currentTaskId), then each QUEUE_STATES dir in order, then adhoc/ (a task
// task-sources.js hasn't materialized into pending/ yet), then done/_archived_no_action/,
// then done/_archived/<month>/ newest month first.

const fs = require('fs');
const path = require('path');

// Kept in sync by hand with python/dashboard/app.py's own QUEUE_STATES (app.py:301) --
// a plain, rarely-changed list of directory names, not business logic.
const QUEUE_STATES = ['pending', 'review', 'approved', 'blocked', 'done', 'needs-clarification', 'awaiting-confirm', 'coordinating'];

function readJsonSafe(fullPath) {
  try {
    return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch {
    return null;
  }
}

function readDirSafe(fullPath) {
  try {
    return fs.readdirSync(fullPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

// Returns { data, foundState } (foundState is 'drafting', one of QUEUE_STATES, 'adhoc',
// or 'archived') or null if the task isn't found anywhere.
function findTaskAnywhere(pipelineDir, taskId) {
  if (!pipelineDir || !taskId) return null;
  const qdir = path.join(pipelineDir, 'queue');

  const draftingRoot = path.join(qdir, 'drafting');
  for (const lane of readDirSafe(draftingRoot)) {
    if (!lane.isDirectory()) continue;
    const data = readJsonSafe(path.join(draftingRoot, lane.name, `${taskId}.json`));
    if (data) return { data, foundState: 'drafting' };
  }

  for (const state of QUEUE_STATES) {
    const data = readJsonSafe(path.join(qdir, state, `${taskId}.json`));
    if (data) return { data, foundState: state };
  }

  const adhocData = readJsonSafe(path.join(qdir, 'adhoc', `${taskId}.json`));
  if (adhocData) return { data: adhocData, foundState: 'adhoc' };

  const derivedData = readJsonSafe(path.join(qdir, 'derived', `${taskId}.json`));
  if (derivedData) return { data: derivedData, foundState: 'derived' };

  const noActionData = readJsonSafe(path.join(qdir, 'done', '_archived_no_action', `${taskId}.json`));
  if (noActionData) return { data: noActionData, foundState: 'archived' };

  const datedArchiveRoot = path.join(qdir, 'done', '_archived');
  const months = readDirSafe(datedArchiveRoot)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse(); // newest month first, matching api_task_anywhere's sorted(..., reverse=True)
  for (const month of months) {
    const data = readJsonSafe(path.join(datedArchiveRoot, month, `${taskId}.json`));
    if (data) return { data, foundState: 'archived' };
  }

  return null;
}

// Bytes read from the start of each task file. Task files are written with
// JSON.stringify(data, null, 2), so the top-level header keys come before the body.
const HEADER_WINDOW_BYTES = 4096;

// Reads only the first HEADER_WINDOW_BYTES of a task file and returns its top-level
// scalar fields (strings, numbers, booleans, null), stopping at the first object or
// array value, i.e. the body. Returns null when the file is unreadable, does not start
// as a JSON object, or has no string id. Assumes pretty-printed (2-space) JSON.
function readHeaderSafe(fullPath) {
  let fd;
  try {
    fd = fs.openSync(fullPath, 'r');
    const buf = Buffer.alloc(HEADER_WINDOW_BYTES);
    const n = fs.readSync(fd, buf, 0, HEADER_WINDOW_BYTES, 0);
    const text = buf.toString('utf8', 0, n);
    if (!/^\s*\{/.test(text)) return null;
    let lines = text.split('\n');
    if (n === HEADER_WINDOW_BYTES) lines = lines.slice(0, -1); // last line may be cut mid-value
    const header = {};
    for (const line of lines) {
      const m = /^  "([^"]+)":\s*(.*?),?\s*$/.exec(line);
      if (!m) continue;
      const v = m[2];
      if (/^"(?:[^"\\]|\\.)*"$/.test(v) || /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/.test(v)) {
        header[m[1]] = JSON.parse(v);
      } else {
        break; // object or array value: the body has started
      }
    }
    if (typeof header.id !== 'string') return null;
    return header;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// Header-only scan of one queue directory. opts.deadlineMs is optional: when it is
// missing or null there is no deadline. Malformed or unreadable files are counted in
// skipped. Once the deadline has passed, no further file is read and truncated is set.
// scanned counts files attempted (readable or not).
function scanTaskHeaders(queueDir, opts) {
  const deadlineMs = opts && opts.deadlineMs;
  const start = Date.now();
  const tasks = [];
  let scanned = 0;
  let skipped = 0;
  let truncated = false;
  const names = readDirSafe(queueDir)
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    if (deadlineMs != null && Date.now() - start >= deadlineMs) {
      truncated = true;
      break;
    }
    scanned++;
    const header = readHeaderSafe(path.join(queueDir, name));
    if (header) tasks.push(header);
    else skipped++;
  }
  return { tasks, scanned, skipped, truncated, elapsed_ms: Date.now() - start };
}

module.exports = { findTaskAnywhere, QUEUE_STATES, readJsonSafe, scanTaskHeaders };
