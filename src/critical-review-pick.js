'use strict';

// The oldest unclaimed review of a CRITICAL item in any other registered project, for a free cloud lane that is about to draft (HUB: a free cloud lane reviews a
// waiting critical item of any project before it drafts). Critical = what src/critical-state.js isCritical says for the critical list: a listed task, a piece of a
// listed task or feature, or a step of a chain split from either (hubPieceOf / parentHub / decomposedFrom / featureSlug).
// Only when no such review is unclaimed in any project, the oldest unclaimed review whose record's `blocks` list names the id of a critical item (task or feature) is
// picked, so a finished repair that a critical item waits for is not queued behind unrelated premium drafts. This is review order only: isCritical and criticalRank
// are not changed, and no check is waived.
// With the `premium` option (CLI flag --premium), and only when neither of the above is unclaimed in any project, the oldest unclaimed review whose record has
// premiumPriority === true is picked. Without the option nothing changes.
// The claim rule is src/review-unclaimed.js (claims live in the HOME instances dir, as in a borrowed review-runner tick). Nothing is written here.
// Any failure answers 'nothing', so a broken read never stops a lane drafting.
//
// CLI: node src/critical-review-pick.js <homePipelineDir> [<homeInstancesDir>] [--premium]  prints "<pipelineDir>\t<file name>" and exits 0, or prints nothing and exits 1.

const fs = require('fs');
const path = require('path');
const { unclaimedReviews } = require('./review-unclaimed.js');

// The ids of the critical list items (task and feature items alike), as a Set.
function criticalIdSet(list) {
  const ids = new Set();
  for (const item of list) {
    if (item && typeof item.id === 'string') ids.add(item.id);
  }
  return ids;
}

// True when the record's `blocks` is a list with an entry that is exactly the id of a critical item. Any other value is not a match.
function blocksCritical(record, criticalIds) {
  if (!record || !Array.isArray(record.blocks)) return false;
  return record.blocks.some((b) => typeof b === 'string' && criticalIds.has(b));
}

// True when the record file's premiumPriority is exactly true. A record that cannot be read or parsed is not a match, so the picker passes it over.
function premiumRecord(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).premiumPriority === true; } catch (e) { return false; }
}

// The oldest unclaimed review across the projects that passes makeFilter(project), or null.
function oldestPick(projects, instancesDir, opts, makeFilter) {
  let best = null;
  for (const p of projects) {
    let names = [];
    try { names = unclaimedReviews(p.pipelineDir, instancesDir, { filter: makeFilter(p), now: opts.now, alive: opts.alive }); } catch (e) { names = []; }
    if (!names.length) continue;
    let mtimeMs;
    try { mtimeMs = fs.statSync(path.join(p.pipelineDir, 'queue', 'review', names[0])).mtimeMs; } catch (e) { continue; }
    if (!best || mtimeMs < best.mtimeMs) best = { pipelineDir: p.pipelineDir, name: names[0], mtimeMs };
  }
  return best;
}

function pickCriticalReview(homePipelineDir, homeInstancesDir, opts = {}) {
  const critical = require('./critical-state.js');
  const list = opts.list || critical.readCriticalList(homePipelineDir);
  const hasList = !!(list && list.length);
  if (!hasList && !opts.premium) return null;
  const projects = opts.projects || require('./pool-projects.js').registeredProjects();
  const instancesDir = homeInstancesDir || path.join(homePipelineDir, 'instances');
  if (hasList) {
    const first = oldestPick(projects, instancesDir, opts, (p) => {
      const cache = new Map();
      return (name, file) => {
        const task = JSON.parse(fs.readFileSync(file, 'utf8'));
        return critical.isCritical(task, list, { pipelineDir: p.pipelineDir, cache });
      };
    });
    if (first) return first;
    try {
      const ids = criticalIdSet(list);
      const repair = oldestPick(projects, instancesDir, opts, () => (name, file) => blocksCritical(JSON.parse(fs.readFileSync(file, 'utf8')), ids));
      if (repair) return repair;
    } catch (e) {
      if (!opts.premium) return null;
    }
  }
  if (!opts.premium) return null;
  return oldestPick(projects, instancesDir, opts, () => (name, file) => premiumRecord(file));
}

module.exports = { pickCriticalReview };

if (require.main === module) {
  let pick = null;
  const premium = process.argv.includes('--premium');
  try { pick = pickCriticalReview(process.argv[2] || process.env.AGENT_MANAGER_PIPELINE_DIR || '', process.argv[3] || process.env.AGENT_MANAGER_INSTANCES_DIR || '', { premium }); } catch (e) { pick = null; }
  if (!pick) process.exit(1);
  process.stdout.write(`${pick.pipelineDir}\t${pick.name}\n`);
}
