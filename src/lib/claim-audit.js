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

// One line in cloud-pass-cap-audit.log (instances dir) when a cloud lane leaves a task because of the pass cap: once per task, lane and pass count, so a lane
// that keeps seeing the same tasks on idle ticks does not grow the log. What a lane has already recorded is in <instances>/cloud-cap-seen/<lane>.json (one
// file per lane, so lanes do not overwrite each other). The log itself is never read back: the old "same as the last line" check read all of it once per
// capped task, and with more than one capped task never matched, so every tick added a line per task (2026-12-13: 41 MB log, 135 capped tasks, 16-18 s for
// one claim check). Best-effort: never affects claiming.
function recordCloudCapAudit(instancesDir, entry) {
  try {
    const seenDir = path.join(instancesDir, 'cloud-cap-seen');
    const seenFile = path.join(seenDir, `${entry.lane}.json`);
    let seen = {};
    try { seen = JSON.parse(fs.readFileSync(seenFile, 'utf8')) || {}; } catch (_) { /* none yet / unreadable -- record again */ }
    if (seen[entry.taskId] === entry.passes) return;
    seen[entry.taskId] = entry.passes;
    fs.mkdirSync(seenDir, { recursive: true });
    fs.appendFileSync(path.join(instancesDir, 'cloud-pass-cap-audit.log'), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
    const tmp = `${seenFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(seen));
    fs.renameSync(tmp, seenFile);
  } catch (_) { /* audit is best-effort */ }
}

module.exports = { recordHubTierAudit, recordFeatureRankAudit, recordCloudCapAudit };
