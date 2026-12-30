'use strict';

// Clean stale duplicate copies of a task id from adhoc/pending queues.
//
// cleanStaleCopies(pipelineDir, id, attempt, nodeId)
//
// Moves copies of the same `id` sitting in queue/adhoc/ or queue/pending/ that
// carry an older `attempt` than the supplied `attempt`, and whose `id` also
// appears in one of the terminal directories (queue/node-sent/, queue/blocked/,
// queue/node-refused/, queue/node-outbox/). The destination is
// pipeline/held/stale-copies/ (created if absent). Nothing is deleted: every
// moved record is accompanied by a history event file recording the move.
//
// A copy that is newer than `attempt`, or still leased to a newer attempt, is
// never moved -- the active work wins. A missing terminal directory counts as
// empty (so nothing is moved unless at least one terminal copy exists). A
// record that vanishes or is not valid JSON while being read is skipped.
//
// Returns the number of records moved. Emits one log line (via the supplied
// `log` callback, defaulting to console.log) with the count. No timers.
//
// History events are written as JSON files named
//   <iso-timestamp>-<original-filename>.history.json
// beside each moved record under held/stale-copies/, containing
//   { id, from, to, attempt, reason, movedAt }
// where `from`/`to` are the relative paths inside the pipeline dir.

const fs = require('node:fs');
const path = require('node:path');

const SOURCE_QUEUES = ['adhoc', 'pending'];
const TERMINAL_DIRS = ['node-sent', 'blocked', 'node-refused', 'node-review', 'node-outbox'];
const HELD_SUBDIR = 'held/stale-copies';

function pipelineQueue(pipelineDir, rel) {
  return path.join(pipelineDir, 'queue', rel);
}

function heldDir(pipelineDir) {
  return path.join(pipelineDir, HELD_SUBDIR);
}

function readJsonSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_e) {
    return null;
  }
}

// Compare two attempt values. attempt is treated as a numeric epoch ms or an
// ISO date string; older values sort first. Returns -1 / 0 / 1, or 0 if either
// side is unreadable (treat as equal -- do not move in ambiguity).
function compareAttempt(a, b) {
  const norm = (v) => {
    if (v == null) return NaN;
    if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
    if (typeof v === 'string') {
      const t = Date.parse(v);
      if (Number.isFinite(t)) return t;
    }
    return NaN;
  };
  const na = norm(a);
  const nb = norm(b);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return 0;
  if (na < nb) return -1;
  if (na > nb) return 1;
  return 0;
}

// True when the record's attempt is strictly older than `target`. False when
// equal, newer, or unreadable.
function isOlderAttempt(record, target) {
  return compareAttempt(record && record.attempt, target) === -1;
}

// True when the record is still leased to a newer attempt than `target`.
function isLeasedToNewerAttempt(record, target) {
  if (!record || !record.leasedTo) return false;
  const leaseAt = record.leaseAt || record.attemptAt;
  if (leaseAt == null) return false;
  return compareAttempt(leaseAt, target) === 1;
}

// True when `id` exists in at least one terminal directory next to the queue.
function hasTerminalCopy(pipelineDir, id) {
  const queue = pipelineQueue(pipelineDir, '');
  for (const dir of TERMINAL_DIRS) {
    const full = path.join(queue, dir);
    let entries;
    try {
      entries = fs.readdirSync(full);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    if (entries.includes(`${id}.json`)) return true;
  }
  return false;
}

// Write a history event file beside the moved record. Returns the path written
// (or null on I/O failure).
function writeHistoryEvent(heldDirPath, originalName, event) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${stamp}-${originalName}`;
  const file = path.join(heldDirPath, `${name}.history.json`);
  try {
    fs.writeFileSync(file, JSON.stringify(event, null, 2));
    return file;
  } catch (_e) {
    return null;
  }
}

function cleanStaleCopies(pipelineDir, id, attempt, nodeId, { log = console.log } = {}) {
  if (!pipelineDir || !id || attempt == null || !nodeId) return 0;

  const queue = pipelineQueue(pipelineDir, '');
  const dest = heldDir(pipelineDir);

  // The id must already be present in at least one terminal directory --
  // otherwise there is nothing to supersede and no reason to move anything.
  if (!hasTerminalCopy(pipelineDir, id)) return 0;

  let moved = 0;

  for (const source of SOURCE_QUEUES) {
    const srcDir = path.join(queue, source);
    let entries;
    try {
      entries = fs.readdirSync(srcDir, { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      if (entry.name !== `${id}.json`) continue;

      const srcFile = path.join(srcDir, entry.name);
      const record = readJsonSafe(srcFile);
      if (!record) continue;

      // Skip copies that are newer than the target attempt, or still leased
      // to a newer attempt -- those are the active work, not stale.
      if (!isOlderAttempt(record, attempt)) continue;
      if (isLeasedToNewerAttempt(record, attempt)) continue;

      try {
        fs.mkdirSync(dest, { recursive: true });
      } catch (_e) {
        continue;
      }

      const fromRel = path.relative(pipelineDir, srcFile);
      const toRel = path.relative(pipelineDir, path.join(dest, entry.name));

      let ok = false;
      try {
        fs.renameSync(srcFile, path.join(dest, entry.name));
        ok = true;
      } catch (_e) {
        ok = false;
      }
      if (!ok) continue;

      const event = {
        id,
        from: fromRel,
        to: toRel,
        attempt: record.attempt,
        reason: 'superseded by newer attempt',
        movedAt: new Date().toISOString(),
      };
      writeHistoryEvent(dest, entry.name, event);
      moved += 1;
    }
  }

  if (moved > 0) {
    log(`cleanStaleCopies: moved ${moved} stale copy(ies) of ${id} to held/stale-copies/`);
  }
  return moved;
}

// The node's own finished copies of a task, from an earlier attempt on this node. A new claim of the same task id would be shadowed by any of them
// (isDeadDuplicate in src/node-pull-entry.js, promoteLeasedAdhoc in src/node-intake-server.js). node-outbox is NOT listed: a copy there is a draft not yet shipped.
const RESTAMP_DIRS = ['blocked', 'node-sent', 'node-refused', 'needs-clarification', 'node-review'];

// archiveTerminalCopies(pipelineDir, id, { reason, log }) moves every queue/<dir>/<id>.json of RESTAMP_DIRS into held/stale-copies/ as
// <iso-stamp>-<dir>-<id>.json with a history event file beside it ({ id, from, to, reason, movedAt }). Nothing is deleted. Used when the primary stamps
// the task for this node again (an escalation): the old copies would otherwise mark the new claim a dead duplicate. Returns the number moved; never throws.
function archiveTerminalCopies(pipelineDir, id, { reason = 'restamped for this node', log = console.log } = {}) {
  if (!pipelineDir || !id || typeof id !== 'string' || id.includes('/') || id.includes('..')) return 0;
  const dest = heldDir(pipelineDir);
  let moved = 0;
  for (const dir of RESTAMP_DIRS) {
    const from = pipelineQueue(pipelineDir, path.join(dir, `${id}.json`));
    if (!fs.existsSync(from)) continue;
    try {
      fs.mkdirSync(dest, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const name = `${stamp}-${dir}-${id}.json`;
      const to = path.join(dest, name);
      fs.renameSync(from, to);
      writeHistoryEvent(dest, name, {
        id, from: path.relative(pipelineDir, from), to: path.relative(pipelineDir, to), reason, movedAt: new Date().toISOString(),
      });
      moved += 1;
    } catch (_e) { /* a copy that cannot be moved stays where it is */ }
  }
  if (moved > 0) log(`node-stale-copies: archived ${moved} old cop${moved === 1 ? 'y' : 'ies'} of ${id} (${reason})`);
  return moved;
}

module.exports = { cleanStaleCopies, archiveTerminalCopies, RESTAMP_DIRS };
