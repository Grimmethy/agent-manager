'use strict';

// stall-rule-facts.js -- builds the six facts that src/stall-rules.js reads from a stalled task.
// Pure: no fs, no timers, no processes, no network. A fact that cannot be known is undefined,
// so decideByRule returns null for it.

const { MODEL_STAGES } = require('./stall-rules');

// The hold fields of isHeld in src/critical-state.js, plus leasedTo: a task lent to another node is claimed too.
const HOLD_FIELDS = ['claimedBy', 'leasedBy', 'leaseUntil', 'leasedTo', 'held', 'hold'];
// History stages that mean the task was requeued or abandoned after the stall.
const MOVED_STAGES = ['requeued', 'abandoned'];
// The reason src/dispatch-claim.js gives for a task a lane passed over, and the history line the skip-list rule leaves (src/stall-rules.js).
const ON_SKIP_LIST = /on this lane's skip list/;
const SKIP_LIST_LEFT = /\(rule: lane-skip-list\)/;

// A lane here writes 'blocked'; a lane on another node is written as 'node-blocked <node id>'.
const isBlock = (stage) => stage === 'blocked' || String(stage).startsWith('node-blocked ');

function ruleFacts({ record, folder, stalled, askedAt, dependencyMerged } = {}) {
  const rec = record && typeof record === 'object' ? record : null;
  const history = rec && Array.isArray(rec.history) ? rec.history : null;
  const askedMs = typeof askedAt === 'string' ? Date.parse(askedAt) : NaN;
  const asked = !Number.isNaN(askedMs);
  const after = (e) => Boolean(e) && Date.parse(e.at) > askedMs;

  return {
    stage: stageOf(folder, stalled),
    claimed: rec ? HOLD_FIELDS.some((k) => Boolean(rec[k])) : undefined,
    movedSinceStall: history && asked
      ? history.some((e) => Boolean(e) && MOVED_STAGES.includes(e.stage) && after(e))
      : undefined,
    waitsOnUnmerged: waitsOn(rec, dependencyMerged),
    // Most records have no premiumPriority field; that means not premium.
    premiumPriority: rec ? rec.premiumPriority === true : undefined,
    blockedSinceAnswer: history && asked
      ? history.some((e) => Boolean(e) && isBlock(e.stage) && after(e))
      : undefined,
    onSkipList: Boolean(stalled) && ON_SKIP_LIST.test(String(stalled.reason || '')),
    skipListLeftBefore: history ? history.some((e) => Boolean(e) && SKIP_LIST_LEFT.test(String(e.detail || ''))) : undefined,
  };
}

// A task in a folder that always goes to the model steps keeps that folder as its stage; otherwise it is the stall's own stage ('unclaimed').
function stageOf(folder, stalled) {
  if (typeof folder !== 'string' || !folder) return undefined;
  if (MODEL_STAGES.includes(folder)) return folder;
  return stalled && typeof stalled.stage === 'string' && stalled.stage ? stalled.stage : undefined;
}

// true when any dependency is not merged; false when all are; undefined when it cannot be known.
function waitsOn(rec, dependencyMerged) {
  if (!rec) return undefined;
  const deps = Array.isArray(rec.dependsOn) ? rec.dependsOn : [];
  if (deps.length === 0) return false;
  if (typeof dependencyMerged !== 'function') return undefined;
  try {
    for (const dep of deps) {
      const merged = dependencyMerged(dep);
      if (typeof merged !== 'boolean') return undefined;
      if (!merged) return true;
    }
    return false;
  } catch (err) {
    return undefined;
  }
}

module.exports = { ruleFacts };
