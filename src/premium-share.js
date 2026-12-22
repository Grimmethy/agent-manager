'use strict';

// premium-share.js -- the other projects' share of a lane's premium turns.
//
// Premium reach (pool-projects.js, borrow_premium_from_projects in scripts/local-worker.sh) lets a lane take a premium task from another
// registered project, but only when the home (active) project has no premium work for that lane: 'the selected repo wins the tie'. With
// hundreds of premium tasks at home that tie never ends, and premium tasks in every other project wait for good (2026-11-28: worker-3090
// had not taken a premium task from agent-manager-pipeline-ops for 2 days or from grillbot for 11, with 355 premium tasks in the home adhoc/).
//
// This module counts a lane's premium turns. While home has premium work, every Nth turn goes to another project that has premium work
// for the lane; the turns in between stay with home. N is the environment variable AGENT_MANAGER_PREMIUM_SHARE_EVERY (default 3: home,
// home, shared; 0 switches the share off, which is the behaviour before this module). When no other project is waiting, the turn stays
// with home and the next waiting project gets the first turn after it appears. Home without premium work never reaches this module:
// the worker borrows as before.
//
// State: ~/.local/state/agent-manager/premium-share.json (AGENT_MANAGER_PREMIUM_SHARE_STATE_PATH overrides), { turns: { <lane>: n } }.
// It is a file of its own so that it never races the pool state file's read-modify-write. Every shared turn is one 'premium-share-turn'
// event in the HOME project's pipeline history; the borrow itself still writes the usual 'premium-borrow' event.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_EVERY = 3;

function shareEvery(env = process.env) {
  const raw = String(env.AGENT_MANAGER_PREMIUM_SHARE_EVERY == null ? '' : env.AGENT_MANAGER_PREMIUM_SHARE_EVERY).trim();
  if (raw === '') return DEFAULT_EVERY;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_EVERY;
}

function statePath(env = process.env) {
  return env.AGENT_MANAGER_PREMIUM_SHARE_STATE_PATH || path.join(os.homedir(), '.local', 'state', 'agent-manager', 'premium-share.json');
}

function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch { return {}; }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// Pure. count = home premium turns this lane has had since its last shared turn. -> { share, count: the count to store }.
function decide({ every, count, othersWaiting }) {
  if (!(every > 0)) return { share: false, count: 0 };
  const next = (Number.isInteger(count) && count > 0 ? count : 0) + 1;
  if (next >= every && othersWaiting === true) return { share: true, count: 0 };
  return { share: false, count: Math.min(next, every) };   // capped: a long wait for a waiting project is still one turn away, not a burst
}

// One premium turn of `lane` while home has premium work. `othersWaiting` is a function (asked only when the turn is due, because it reads
// every registered project's queue). Returns true when this turn goes to another project. Never throws: any failure keeps the turn at home.
function takeTurn({ lane, every = shareEvery(), file = statePath(), othersWaiting, homePipelineDir = null } = {}) {
  try {
    const key = String(lane || 'worker');
    const state = readState(file);
    const turns = state.turns && typeof state.turns === 'object' ? state.turns : {};
    const count = Number(turns[key]) || 0;
    const due = every > 0 && count + 1 >= every;
    const result = decide({ every, count, othersWaiting: due ? othersWaiting() === true : false });
    writeState(file, { ...state, turns: { ...turns, [key]: result.count } });
    if (result.share && homePipelineDir) {
      try { require('./pipeline-history.js').logPipelineEvent(homePipelineDir, 'premium-share-turn', { lane: key, every }); } catch { /* best-effort audit trail */ }
    }
    return result.share;
  } catch { return false; }
}

module.exports = { DEFAULT_EVERY, shareEvery, statePath, decide, takeTurn };

if (require.main === module) {
  // node src/premium-share.js --turn <homePipelineDir> <lane>    exit 0: this premium turn goes to another project; exit 1: it stays at home
  const [flag, home, lane] = process.argv.slice(2);
  if (flag !== '--turn' || !lane) {
    console.error('usage: premium-share.js --turn <homePipelineDir> <lane>');
    process.exit(2);
  }
  const othersWaiting = () => require('./pool-projects.js').premiumProjects({ role: 'worker', lane }).length > 0;
  process.exit(takeTurn({ lane, homePipelineDir: home || null, othersWaiting }) ? 0 : 1);
}
