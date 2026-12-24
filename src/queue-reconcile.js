'use strict';
// Duplicate reconcile (step 1 of 5).
// When two live copies of one task id exist across queue state folders, this marks the
// older copy as stale by writing queue/stale/<id>.reason.json. It does NOT move or delete
// either record: the move is deferred until the write-protocol fix lands (human design
// decision, Option 3). Nothing calls this module yet. The no-overwrite guarantee depends
// on placeNoClobber's hard-link path (EEXIST when the reason file already exists).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { QUEUE_STATES } = require('./task-anywhere');
const { placeNoClobber } = require('./queue-owner');
const { appendHistoryEvent: defaultAppendHistoryEvent } = require('./task-history');

function checkId(id) {
  if (typeof id !== 'string' || id === '' || id === '.' ||
      id.includes('/') || id.includes('\\') || id.includes('..')) {
    throw new Error(`queue-reconcile: invalid id ${JSON.stringify(id)}`);
  }
}

// One entry per queue state folder that holds <id>.json, in QUEUE_STATES order.
function copiesOf(pipelineDir, id) {
  const out = [];
  QUEUE_STATES.forEach((state, order) => {
    const p = path.join(pipelineDir, 'queue', state, `${id}.json`);
    let st;
    try {
      st = fs.statSync(p);
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    out.push({ state, path: p, mtimeMs: st.mtimeMs, order });
  });
  return out;
}

/**
 * Mark the older of several live copies of <id> as stale.
 * opts.pipelineDir is required. opts.appendHistoryEvent is an optional override for tests.
 * Returns { action: 'none' | 'already-marked' | 'marked' | 'skipped', ... }.
 */
function reconcileDuplicates(id, opts) {
  checkId(id);
  if (!opts || !opts.pipelineDir) {
    throw new Error('queue-reconcile: opts.pipelineDir is required');
  }
  const pipelineDir = opts.pipelineDir;
  const record = opts.appendHistoryEvent || defaultAppendHistoryEvent;

  const copies = copiesOf(pipelineDir, id);
  if (copies.length < 2) return { action: 'none' };

  const staleDir = path.join(pipelineDir, 'queue', 'stale');
  const reasonPath = path.join(staleDir, `${id}.reason.json`);
  if (fs.existsSync(reasonPath)) return { action: 'already-marked', path: reasonPath };

  // Newest copy is kept; ties go to the earlier state in QUEUE_STATES order.
  const sorted = copies.slice().sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.order - b.order));
  const kept = sorted[0];
  const stale = sorted.slice(1);

  const reason = {
    id,
    folders: copies.map((c) => c.state),
    kept: { state: kept.state, path: kept.path },
    stale: stale.map((c) => ({ state: c.state, path: c.path })),
    at: new Date().toISOString(),
  };

  fs.mkdirSync(staleDir, { recursive: true });
  const tmp = path.join(staleDir, `.${id}.reason.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(reason, null, 2));
  try {
    placeNoClobber(tmp, reasonPath);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    if (e.code === 'EEXIST') return { action: 'skipped', reason: 'marker-exists' };
    throw e;
  }

  // History is recorded on a per-call task object; no persistence hook is assumed here.
  const task = { id, history: [] };
  const entry = record(task, 'stale-marked',
    `kept ${kept.state}; stale ${stale.map((c) => c.state).join(',')}`);
  return { action: 'marked', reasonPath, kept: reason.kept, stale: reason.stale, historyEntry: entry };
}

module.exports = { reconcileDuplicates };
