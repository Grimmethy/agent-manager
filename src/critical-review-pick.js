'use strict';

// The oldest unclaimed review of a CRITICAL item in any other registered project, for a free cloud lane that is about to draft (HUB: a free cloud lane reviews a
// waiting critical item of any project before it drafts). Critical = what src/critical-state.js isCritical says for the critical list: a listed task, a piece of a
// listed task or feature, or a step of a chain split from either (hubPieceOf / parentHub / decomposedFrom / featureSlug).
// The claim rule is src/review-unclaimed.js (claims live in the HOME instances dir, as in a borrowed review-runner tick). Nothing is written here.
// Any failure answers 'nothing', so a broken read never stops a lane drafting.
//
// CLI: node src/critical-review-pick.js <homePipelineDir> [<homeInstancesDir>]  prints "<pipelineDir>\t<file name>" and exits 0, or prints nothing and exits 1.

const fs = require('fs');
const path = require('path');
const { unclaimedReviews } = require('./review-unclaimed.js');

function pickCriticalReview(homePipelineDir, homeInstancesDir, opts = {}) {
  const critical = require('./critical-state.js');
  const list = opts.list || critical.readCriticalList(homePipelineDir);
  if (!list || !list.length) return null;
  const projects = opts.projects || require('./pool-projects.js').registeredProjects();
  const instancesDir = homeInstancesDir || path.join(homePipelineDir, 'instances');
  let best = null;
  for (const p of projects) {
    const cache = new Map();
    const filter = (name, file) => {
      const task = JSON.parse(fs.readFileSync(file, 'utf8'));
      return critical.isCritical(task, list, { pipelineDir: p.pipelineDir, cache });
    };
    let names = [];
    try { names = unclaimedReviews(p.pipelineDir, instancesDir, { filter, now: opts.now, alive: opts.alive }); } catch (e) { names = []; }
    if (!names.length) continue;
    let mtimeMs;
    try { mtimeMs = fs.statSync(path.join(p.pipelineDir, 'queue', 'review', names[0])).mtimeMs; } catch (e) { continue; }
    if (!best || mtimeMs < best.mtimeMs) best = { pipelineDir: p.pipelineDir, name: names[0], mtimeMs };
  }
  return best;
}

module.exports = { pickCriticalReview };

if (require.main === module) {
  let pick = null;
  try { pick = pickCriticalReview(process.argv[2] || process.env.AGENT_MANAGER_PIPELINE_DIR || '', process.argv[3] || process.env.AGENT_MANAGER_INSTANCES_DIR || ''); } catch (e) { pick = null; }
  if (!pick) process.exit(1);
  process.stdout.write(`${pick.pipelineDir}\t${pick.name}\n`);
}
