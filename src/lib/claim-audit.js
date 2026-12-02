'use strict';

const fs = require('fs');
const path = require('path');
const { HUB_TIER_PRIORITY } = require('../hub-priority.js');

// Audit trail for the hub tier (AGENTS.md "build for after-the-fact audit"): when the head-of-queue task is in the hub tier and a
// non-hub candidate would have outranked it by its natural priority, append one JSON line to <instances>/hub-tier-audit.log naming
// both. Written from the claim path, so a line identical (task + displaced task) to the previous one is skipped -- an idle-tick
// re-evaluation of the same queue must not grow the log. Best-effort: never affects claiming, and stdout (names only) is untouched.
function recordHubTierAudit(rankable, instancesDir) {
  try {
    const head = rankable[0];
    if (!head || !head.hubTier || head.priority !== HUB_TIER_PRIORITY) return;
    const displaced = rankable.slice(1).find((r) => !r.hubTier && r.naturalPriority < head.naturalPriority);
    if (!displaced) return;
    const file = path.join(instancesDir, 'hub-tier-audit.log');
    const entry = {
      ts: new Date().toISOString(), taskId: head.id, hubId: head.hubId, hubRank: head.hubKey.rank,
      naturalRank: head.naturalPriority, displacedTaskId: displaced.id, displacedRank: displaced.naturalPriority,
    };
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      if (last.taskId === entry.taskId && last.displacedTaskId === entry.displacedTaskId) return;
    } catch (_) { /* no log yet / unreadable last line -- write */ }
    fs.mkdirSync(instancesDir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch (_) { /* audit is best-effort */ }
}

// Audit trail for the feature-rank order (FF-1/1f), modelled on recordHubTierAudit: when the head of the queue is there BECAUSE of its feature rank
// (another task would be first under the same order without rank), append one JSON line to feature-rank-claim-audit.log in the instances dir. A line
// identical to the last one (same task, same displaced task) is not written again, so idle ticks do not grow the log. Best-effort: never affects claiming.
// (Its own file: feature-rank-audit.log already holds the rank map's state changes, written by src/feature-rank.js, with another row shape.)
// `withoutRank` is the comparator of before (priority, hub key, mtime); premium rows sort first in it too, so a premium head is never audited here.
function recordFeatureRankAudit(rankable, instancesDir, withoutRank) {
  try {
    const head = rankable[0];
    if (!head || head.featureRank === null || head.featureRank === undefined) return;
    const first = rankable.slice().sort(withoutRank)[0];
    if (!first || first.id === head.id) return;
    const file = path.join(instancesDir, 'feature-rank-claim-audit.log');
    const entry = {
      ts: new Date().toISOString(), taskId: head.id, featureSlug: head.featureSlug || null, rank: head.featureRank,
      displacedTaskId: first.id, displacedRank: first.featureRank === undefined ? null : first.featureRank, displacedPriority: first.priority,
    };
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      if (last.taskId === entry.taskId && last.displacedTaskId === entry.displacedTaskId) return;
    } catch (_) { /* no log yet / unreadable last line -- write */ }
    fs.mkdirSync(instancesDir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch (_) { /* audit is best-effort */ }
}

// One line in cloud-pass-cap-audit.log (instances dir) when a cloud lane leaves a task because of the pass cap; the same task and lane as the last line is
// not written again, so a lane that keeps seeing the task on idle ticks does not grow the log. Best-effort: never affects claiming.
function recordCloudCapAudit(instancesDir, entry) {
  try {
    const file = path.join(instancesDir, 'cloud-pass-cap-audit.log');
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      if (last.taskId === entry.taskId && last.lane === entry.lane) return;
    } catch (_) { /* no log yet / unreadable last line -- write */ }
    fs.mkdirSync(instancesDir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch (_) { /* audit is best-effort */ }
}

module.exports = { recordHubTierAudit, recordFeatureRankAudit, recordCloudCapAudit };
