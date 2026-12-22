'use strict';

// Node code sync, step 2 (FF-6 / 6c): when decideSync (src/node-code-sync.js) says wok published newer code and the mode is on, download the bundle, gate it, apply it with pullCode
// (which plans the restart) and record the rollback marker. It never restarts a unit, never runs a git write command itself (applyCode's import script does the one fast-forward),
// never forces, and has no timers: the heartbeat (step 6d) is the trigger.
// syncCode(deps) resolves { mode, result, sha8, reason }. It resolves decideSync's own answer for everything except 'moved'. For 'moved':
//   applied          the bundle passed the gate and pullCode applied it; the rollback marker was written (recordApply, previous = the old HEAD, target = the new sha)
//   refused          applyCode answered dirty-or-diverged: state.refusedSha is set to the wanted sha, so decideSync skips it until wok publishes another
//   bad-bundle       checkBundle refused the bundle (does not parse, wrong HEAD): state.refusedSha is set the same way, nothing was applied
//   download-failed  the download failed: retryAfter is set 5 minutes ahead like a network failure in decideSync
//   not-applied      pullCode answered anything else without applying (for example current, or not-a-git-work-tree): audited with its reason
//   error            anything threw: audited, not thrown
// The rollback marker is written only after an apply that happened, so a refused or failed attempt never leaves a marker the rollback judge would take for a pending update.
// The bundle goes into a fresh temporary directory as <name>.part and is renamed when complete; the directory is removed on every path. One audit line per attempt goes to
// instances/code-sync.log (the file decideSync writes).

const http = require('http');
const https = require('https');
const nodeFs = require('fs');
const os = require('os');
const path = require('path');
const { decideSync, readState, writeState, auditLine, NETWORK_COOLDOWN_MS } = require('./node-code-sync');
const { checkBundle } = require('./node-code-gate');
const { pullCode } = require('./node-code-pull');
const { recordApply } = require('./node-code-rollback');
const { readToken } = require('./node-heartbeat');

const DOWNLOAD_IDLE_TIMEOUT_MS = 60000;

// Default download(url, headers, destFile): streams the answer body into destFile; rejects on a connection error, an idle socket, or an HTTP status other than 200.
function defaultDownload(url, headers, destFile, fs = nodeFs) {
  return new Promise((resolve, reject) => {
    const mod = String(url).startsWith('https:') ? https : http;
    const req = mod.get(url, { headers, timeout: DOWNLOAD_IDLE_TIMEOUT_MS }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const out = fs.createWriteStream(destFile);
      res.pipe(out);
      out.on('finish', () => resolve());
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function syncCode(deps = {}) {
  const decided = await decideSync(deps);
  if (decided.result !== 'moved') return decided;
  const env = deps.env || process.env;
  const fs = deps.fs || nodeFs;
  const now = deps.now || Date.now;
  const download = deps.download || ((url, headers, dest) => defaultDownload(url, headers, dest, fs));
  const gate = deps.checkBundle || checkBundle;
  const pull = deps.pullCode || pullCode;
  const apply = deps.recordApply || recordApply;
  const run = deps.run || ((cmd, args) => require('child_process').execFileSync(cmd, args, { encoding: 'utf8' }));
  const { nodeRepoDir, pipelineDir } = deps;
  const { sha, bundle, branch } = decided.entry;
  const nowMs = now();
  const answer = (result, reason) => {
    auditLine(fs, pipelineDir, nowMs, `wanted=${sha.slice(0, 8)} mode=${decided.mode} result=${result} reason=${reason}`);
    return { mode: decided.mode, result, sha8: sha.slice(0, 8), reason };
  };
  const refuse = (result, reason) => {
    writeState(fs, pipelineDir, { ...readState(fs, pipelineDir), refusedSha: sha });
    return answer(result, reason);
  };
  let dir = null;
  try {
    const base = String(env.AGENT_MANAGER_CODE_URL || '').trim().replace(/\/+$/, '');
    const headers = { Authorization: `Bearer ${readToken(String(env.AGENT_MANAGER_NODE_TOKEN_FILE).trim())}`, 'X-Node-Id': String(env.AGENT_MANAGER_NODE_ID).trim() };
    dir = fs.mkdtempSync(path.join(deps.tmpRoot || os.tmpdir(), 'node-code-sync-'));
    const bundlePath = path.join(dir, bundle);
    try {
      await download(`${base}/code/${bundle}`, headers, `${bundlePath}.part`);
      fs.renameSync(`${bundlePath}.part`, bundlePath);
    } catch (e) {
      writeState(fs, pipelineDir, { ...readState(fs, pipelineDir), retryAfter: nowMs + NETWORK_COOLDOWN_MS });
      return answer('download-failed', String((e && e.message) || e).slice(0, 120));
    }
    fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify({ sha, bundle, branch })}\n`);
    const gated = gate({ bundlePath, branch, sha });
    if (!gated || gated.ok !== true) return refuse('bad-bundle', `${gated && gated.file ? `${gated.file}: ` : ''}${gated && gated.error ? gated.error : 'the gate refused the bundle'}`.slice(0, 200));
    const previous = run('git', ['-C', nodeRepoDir, 'rev-parse', 'HEAD']).trim();
    const pulled = pull(dir, nodeRepoDir, { ...deps, env, run, pipelineDir, fs, now });
    if (pulled && pulled.applied === true) {
      apply({ pipelineDir, previous, target: sha, env, now: nowMs, fs });
      return answer('applied', 'applied; the restart is planned');
    }
    if (pulled && pulled.reason === 'dirty-or-diverged') return refuse('refused', 'dirty-or-diverged: the checkout has local changes or has diverged');
    return answer('not-applied', String((pulled && pulled.reason) || 'pullCode did not apply').slice(0, 160));
  } catch (e) {
    return answer('error', String((e && e.message) || e).slice(0, 160));
  } finally {
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* nothing more to do */ }
    }
  }
}

module.exports = { syncCode, defaultDownload };
