'use strict';

// Node code sync, step 3 (FF-9 / FF-10, wiring): what the heartbeat does after an update was applied, once per heartbeat, no timers of its own:
//   1. drain: drainStep (src/node-code-drain.js) holds the node and reports ready when every lane is idle or disabled and nothing is drafting; on ready, finishDrain
//      restarts what the update needs and clears only the code-sync pause. A restart that finished is noted on the rollback marker (markRestartDone).
//   2. a rollback marker whose restart is not pending (nothing needed restarting, or the restart finished) is marked restart-done: without this a good update that needed no
//      restart would never reach 'good' and the judge would roll it back at the deadline.
//   3. judge (src/node-code-rollback.js): 'good' deletes the marker; 'rollback' (past the deadline and not confirmed) calls restorePrevious, only when AGENT_MANAGER_CODE_PULL is on.
// codeRestartStep resolves { mode, drain, finish, judge, restore, error? } and never throws. It does nothing unless AGENT_MANAGER_CODE_PULL is dry-run or on and a pipeline dir is
// given. heartbeatOk is true when the registry answered this heartbeat. The sha the node reports is HEAD of the checkout (the loaded sha is a separate feature, FF-11), so 'good'
// today means: restart done, registry answered, checkout at the target.

const nodeFs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const drainModule = require('./node-code-drain');
const rollbackModule = require('./node-code-rollback');
const { PENDING_FILE } = require('./node-code-restart');

function defaultRun(cmd, args) {
  return childProcess.execFileSync(cmd, args, { encoding: 'utf8' });
}

// True when the pending record on disk says a restart was attempted. A missing or unreadable file counts as no record.
function pendingRestartAttempted(fs, pipelineDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pipelineDir, 'instances', PENDING_FILE), 'utf8')).restartAttempted === true;
  } catch (e) {
    return false;
  }
}

// opts: env, pipelineDir, nodeRepoDir, heartbeatOk, now (function), fs, run (git, for HEAD), notify (replaces the notice sender, tests), finishRun / rollbackRun (override the restart and the restore commands, tests), drain, rollback (module overrides, tests).
async function codeRestartStep(opts = {}) {
  const env = opts.env || process.env;
  const mode = env.AGENT_MANAGER_CODE_PULL;
  const out = { mode, drain: 'none', finish: 'none', judge: 'none', restore: 'none' };
  const { pipelineDir, nodeRepoDir } = opts;
  if (!['dry-run', 'on'].includes(mode) || !pipelineDir || !nodeRepoDir) return out;
  const fs = opts.fs || nodeFs;
  const now = opts.now || Date.now;
  const run = opts.run || defaultRun;
  const drain = opts.drain || drainModule;
  const rollback = opts.rollback || rollbackModule;
  const notice = opts.notify ? { notify: opts.notify } : {};
  try {
    const reportedSha = String(run('git', ['-C', nodeRepoDir, 'rev-parse', 'HEAD'])).trim();
    out.drain = drain.drainStep({ pipelineDir, env, now, ...notice, ...(opts.finishRun ? { run: opts.finishRun } : {}) });
    // 'none' with an attempted restart still on disk: finish it here (on only; dry-run changes nothing).
    const finishable = out.drain === 'ready' || (out.drain === 'none' && mode === 'on' && pendingRestartAttempted(fs, pipelineDir));
    if (finishable) {
      out.finish = drain.finishDrain({ pipelineDir, env, now, ...notice, checkedOutSha: reportedSha, ...(opts.finishRun ? { run: opts.finishRun } : {}) });
      if (out.finish === 'restarted') rollback.markRestartDone({ pipelineDir, fs });
    }
    if (!fs.existsSync(path.join(pipelineDir, 'instances', PENDING_FILE))) rollback.markRestartDone({ pipelineDir, fs });
    const verdict = rollback.judge({ pipelineDir, heartbeatOk: opts.heartbeatOk === true, reportedSha, now: now(), fs });
    out.judge = verdict.decision;
    if (verdict.decision === 'rollback' && mode === 'on') {
      const restored = await rollback.restorePrevious({ repoDir: nodeRepoDir, pipelineDir, env, fs, now: now(), ...notice, ...(opts.rollbackRun ? { run: opts.rollbackRun } : {}) });
      out.restore = restored.action;
    }
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 160);
  }
  return out;
}

module.exports = { codeRestartStep };
