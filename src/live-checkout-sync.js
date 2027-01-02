'use strict';

// live-checkout-sync.js -- bring the live checkout forward to origin/<branch> when it is safe.
//
// Scope: event-driven (branch_merged drain, see queue-events.js). No timer, no poll.
//
//   1. checkDrift() -> { state, branch, ahead, behind }
//   2. If state === 'behind' and the working tree is clean (git status --porcelain=v1 -uno
//      prints nothing; untracked files are ignored by -uno):
//        - mode 'on'   : run `git merge --ff-only origin/<branch>` and record old + new HEAD
//        - mode 'dry-run': record 'would fast-forward' and change nothing
//      Otherwise refuse:
//        - dirty         : list modified/staged file names
//        - ahead/diverged: list local-only commit shas from `git rev-list origin/<branch>..HEAD`
//   3. One notice per state change at level 'summary' with key `live-checkout:<state>`.
//      Persist last state in a small JSON file next to the audit log. When the state
//      returns to 'current' from something else, send a 'recovered' notice.
//
// Hard constraints (a test greps the source for these):
//   Never run destructive or history-rewriting git commands, and never pass a
//   force flag to any git invocation.
//
// AGENT_MANAGER_LIVE_SYNC=on|dry-run|off (default on).
//
// Unit restarts (FF-3/3b): after a successful fast-forward (mode 'on') the changed paths (`git diff --name-only old..new`) go through restartActions()
// (src/live-checkout-restart-rule.js); when units is true, each unit in AGENT_MANAGER_LIVE_SYNC_UNITS (comma separated, default
// am-node-registry.service,am-package-intake.service, both user units) gets `systemctl --user restart <unit>` once. A failing restart is audited
// (`restarts` on the ff line) and noticed (summary, key live-checkout:restart-failed) and does not stop the next unit. In dry-run the audit line only says
// 'would restart <unit> because <paths>'. The event is the fast-forward itself: no timer.
//
// Pipeline restart (FF-3/3c): when restartActions().pipeline is true after the fast-forward (mode 'on'), src/live-checkout-drain.js records the pending restart and takes its first
// drain step (the _pause-node marker with source wok, then stop.sh and launch.sh once every lane is idle); in dry-run the audit line only says 'would drain and restart the pipeline
// because <paths>'. options.drain ({requestPipelineRestart, drainStep}) replaces the module in tests. options.run(cmd, args) -> {code, out, err} replaces systemctl in tests.
//
// Publishing the node code bundle (FF-13, "every merge to master publishes by itself"). Gate AGENT_MANAGER_LIVE_CHECKOUT_SYNC=on (default dry-run), separate from the
// sync gate above. The trigger is the watchdog's existing run of src/branch-conflict-readmit-sweep.js (it runs when a task record, a verdict or a remote ref changed, and
// on that sweep gate's safety net), which calls publishFromSweep: fetch, then publish origin/master when it differs from the published sha. It sees every way master moves
// (dashboard merge, merge loop, a hand merge or push, a push from another clone at the next run). Publishing only: nothing is restarted or merged here.
//   HOLD   while the file AGENT_MANAGER_CODE_PUBLISH_HOLD (default ~/handoff/am-watch/HOLD-PUBLISH on this machine) exists, a new sha is not published.
//   GAP    a new sha waits AGENT_MANAGER_CODE_PUBLISH_GAP_MIN (default 25, the gap the hand publish script used: a node pauses to apply each one) after the last
//          publish (the mtime of latest.json); the next sweep run after that publishes the newest master.
//
// CLI: node src/live-checkout-sync.js <repo-dir> [--pipeline-dir DIR] [--mode on|dry-run]

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('fs');
const path = require('node:path');
const { checkDrift } = require('./live-checkout-drift');
const { notify } = require('./notify');
const { writeJsonAtomicSync } = require('./atomic-write');
const os = require('node:os');
const { publishCode, readPublished } = require('./node-code-publish');
const { restartActions } = require('./live-checkout-restart-rule');
const liveDrain = require('./live-checkout-drain');

const AUDIT_FILE = 'live-checkout-sync.audit.jsonl';
const STATE_FILE = 'live-checkout-sync-state.json';
const GIT_TIMEOUT_MS = 10_000;
// Publish-only git calls (fetch and publish) get their own, longer timeout: the 10 s default timed out in production.
const PUBLISH_GIT_TIMEOUT_MS = 60000;
const DEFAULT_UNITS = ['am-node-registry.service', 'am-package-intake.service'];
const RESTART_TIMEOUT_MS = 60_000;
const SHOWN_PATHS = 5;
const DEFAULT_PUBLISH_GAP_MIN = 25;
const PUBLISHED_REPO = 'agent-manager';

function mode(env) {
  // Unset or blank means on: the sync is on by default (an explicit 'off' still turns it off).
  const raw = env ? env.AGENT_MANAGER_LIVE_SYNC : undefined;
  const v = String(raw === undefined || raw === null || String(raw).trim() === '' ? 'on' : raw).toLowerCase();
  return v === 'on' || v === 'true' || v === '1' ? 'on' : v === 'dry-run' ? 'dry-run' : 'off';
}

function defaultGit(repoDir, args, timeoutMs) {
  try {
    return { code: 0, out: execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: timeoutMs || GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    }) };
  } catch (e) {
    return { code: typeof e.status === 'number' ? e.status : 2, out: String(e.stdout || ''), err: String(e.stderr || '') };
  }
}

function liveSyncUnits(env) {
  const names = String(env && env.AGENT_MANAGER_LIVE_SYNC_UNITS || '').split(',').map((n) => n.trim()).filter(Boolean);
  return names.length > 0 ? names : DEFAULT_UNITS;
}

function defaultRun(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: RESTART_TIMEOUT_MS });
  return { code: typeof r.status === 'number' ? r.status : 1, out: r.stdout || '', err: r.stderr || (r.error ? String(r.error.message) : '') };
}

// Restarts (or, in dry-run, only describes) the units the changed paths need. Never throws.
// Returns { units: boolean, restarts: [{unit, ok, error?}], would: [string] }; restarts is empty in dry-run, would is empty in mode on.
async function restartUnitsFor(repoDir, range, options, dry) {
  const env = options.env || process.env;
  const git = options.git || defaultGit;
  const run = options.run || defaultRun;
  const notifyFn = options.notify || notify;
  const result = { units: false, pipeline: false, matchedPipeline: [], restarts: [], would: [] };
  const diff = git(repoDir, ['diff', '--name-only', range]);
  if (diff.code !== 0) {
    result.error = `git diff ${range} failed: ${diff.err || diff.out || ''}`.trim();
    return result;
  }
  const paths = diff.out.split('\n').map((l) => l.trim()).filter(Boolean);
  const actions = restartActions(paths);
  result.units = actions.units;
  result.pipeline = actions.pipeline;
  result.matchedPipeline = actions.matched.pipeline;
  if (!actions.units && !actions.pipeline) return result;
  const shown = (list) => list.slice(0, SHOWN_PATHS).join(', ') + (list.length > SHOWN_PATHS ? ', ...' : '');
  const because = shown(actions.matched.units);
  if (dry && actions.pipeline) result.would.push(`would drain and restart the pipeline because ${shown(actions.matched.pipeline)}`);
  for (const unit of actions.units ? liveSyncUnits(env) : []) {
    if (dry) {
      result.would.push(`would restart ${unit} because ${because}`);
      continue;
    }
    let r;
    try {
      r = run('systemctl', ['--user', 'restart', unit]);
    } catch (e) {
      r = { code: 1, err: (e && e.message) || String(e) };
    }
    if (r.code === 0) {
      result.restarts.push({ unit, ok: true });
      continue;
    }
    const error = String(r.err || r.out || `exit ${r.code}`).trim().slice(0, 300);
    result.restarts.push({ unit, ok: false, error });
    try {
      await notifyFn({ level: 'summary', key: 'live-checkout:restart-failed', title: `live checkout: restart of ${unit} failed`, text: `After a fast-forward, systemctl --user restart ${unit} failed: ${error}` });
    } catch (e) { /* the notice is best effort */ }
  }
  return result;
}

function readLastState(statePath) {
  try {
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return (data && typeof data.lastState === 'string') ? data.lastState : '';
  } catch {
    return '';
  }
}

function readStateObject(statePath) {
  try {
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return (data && typeof data === 'object') ? data : {};
  } catch {
    return {};
  }
}

// Merges fields into the state file so the last-state and publish-failure flags do not overwrite each other.
function writeStateFields(statePath, fields) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  writeJsonAtomicSync(statePath, { ...readStateObject(statePath), ...fields, updated: new Date().toISOString() });
}

function writeLastState(statePath, lastState) {
  writeStateFields(statePath, { lastState });
}

function appendAudit(auditPath, entry) {
  fs.mkdirSync(path.dirname(auditPath), { recursive: true });
  fs.appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

async function sendNotice(notifyFn, statePath, fromState, toState) {
  if (toState === 'current' && fromState !== 'current') {
    const result = await notifyFn({
      level: 'summary',
      key: 'live-checkout:recovered',
      title: 'live checkout recovered',
      text: `Live checkout is current with origin/master.`,
    });
    writeLastState(statePath, 'current');
    return result;
  }
  if (toState === fromState) {
    return { sent: false, reason: 'no-change' };
  }
  const result = await notifyFn({
    level: 'summary',
    key: `live-checkout:${toState}`,
    title: `live checkout: ${toState}`,
    text: `Live checkout is ${toState}.`,
  });
  writeLastState(statePath, toState);
  return result;
}

// The branch origin names as its base, detected the same way as apply-workdir detectBase: origin/HEAD first, then main or master.
function originBase(repoDir, git) {
  const head = git(repoDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head.code === 0 && String(head.out || '').trim()) return String(head.out).trim().replace(/^origin\//, '');
  for (const b of ['main', 'master']) {
    const r = git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`]);
    if (r.code === 0) return b;
  }
  return '';
}

async function syncLiveCheckout(repoDir, options = {}) {
  const env = options.env || process.env;
  const git = options.git || defaultGit;
  const notifyFn = options.notify || notify;
  const pipelineDir = options.pipelineDir || repoDir;

  if (mode(env) === 'off') {
    return { action: 'skipped', reason: 'mode-off' };
  }

  const auditPath = path.join(pipelineDir, AUDIT_FILE);
  const statePath = path.join(pipelineDir, STATE_FILE);

  const drift = checkDrift(repoDir, {
    execGit: (args) => {
      const r = git(repoDir, args);
      if (r.code !== 0 && r.err) {
        throw new Error(`${args.join(' ')}: ${r.err}`);
      }
      return r.out;
    },
  });

  if (drift.state === 'error') {
    appendAudit(auditPath, { action: 'error', error: drift.error });
    return { action: 'error', error: drift.error };
  }

  const fromState = readLastState(statePath);

  if (drift.state === 'current') {
    appendAudit(auditPath, { action: 'current', branch: drift.branch });
    await sendNotice(notifyFn, statePath, fromState, 'current');
    return { action: 'current', branch: drift.branch };
  }

  if (drift.state === 'behind') {
    // Fast-forward only the checkout that is on origin's base branch; any other branch is left unchanged and logged.
    const base = originBase(repoDir, git);
    if (!base || drift.branch !== base) {
      appendAudit(auditPath, { action: 'skipped', reason: 'other-branch', branch: drift.branch, base: base || null, behind: drift.behind, message: `checkout is on ${drift.branch}, not origin base ${base || 'unknown'}; left unchanged` });
      return { action: 'skipped', reason: 'other-branch', branch: drift.branch };
    }
    const status = git(repoDir, ['status', '--porcelain=v1', '-uno']);
    const dirty = status.out && status.out.trim().length > 0;
    if (dirty) {
      const files = status.out.split('\n').filter(Boolean).map((l) => l.slice(3)).join(', ');
      appendAudit(auditPath, { action: 'refused', reason: 'dirty', files, behind: drift.behind });
      await sendNotice(notifyFn, statePath, fromState, 'behind');
      return { action: 'refused', reason: 'dirty', files };
    }
    if (mode(env) === 'dry-run') {
      const planned = await restartUnitsFor(repoDir, `HEAD..origin/${drift.branch}`, options, true);
      appendAudit(auditPath, { action: 'would-ff', branch: drift.branch, behind: drift.behind, ...(planned.would.length ? { would: planned.would } : {}), ...(planned.error ? { restartError: planned.error } : {}) });
      await sendNotice(notifyFn, statePath, fromState, 'behind');
      return { action: 'would-ff', branch: drift.branch, behind: drift.behind };
    }
    const before = git(repoDir, ['rev-parse', 'HEAD']);
    const merge = git(repoDir, ['merge', '--ff-only', `origin/${drift.branch}`]);
    if (merge.code !== 0) {
      appendAudit(auditPath, {
        action: 'ff-error',
        error: merge.err || merge.out || 'merge --ff-only failed',
        behind: drift.behind,
      });
      await sendNotice(notifyFn, statePath, fromState, 'behind');
      return { action: 'ff-error', error: merge.err || merge.out || 'merge --ff-only failed' };
    }
    const after = git(repoDir, ['rev-parse', 'HEAD']);
    const restarted = await restartUnitsFor(repoDir, `${before.out.trim()}..${after.out.trim()}`, options, false);
    let pipelineDrain = null;
    if (restarted.pipeline) {
      const drain = options.drain || liveDrain;
      try {
        drain.requestPipelineRestart({ pipelineDir, newSha: after.out.trim(), paths: restarted.matchedPipeline, fs });
        pipelineDrain = drain.drainStep({ pipelineDir, repoDir, env, notify: notifyFn, fs, ...(options.drainDeps || {}) });
      } catch (e) {
        pipelineDrain = 'error';
      }
    }
    appendAudit(auditPath, {
      action: 'ff',
      branch: drift.branch,
      behind: drift.behind,
      oldHead: before.out.trim(),
      newHead: after.out.trim(),
      ...(restarted.restarts.length ? { restarts: restarted.restarts } : {}),
      ...(pipelineDrain ? { pipelineDrain } : {}),
      ...(restarted.error ? { restartError: restarted.error } : {}),
    });
    await sendNotice(notifyFn, statePath, fromState, 'current');
    return {
      action: 'ff',
      branch: drift.branch,
      behind: drift.behind,
      oldHead: before.out.trim(),
      newHead: after.out.trim(),
      restarts: restarted.restarts,
      ...(pipelineDrain ? { pipelineDrain } : {}),
    };
  }

  // ahead or diverged
  const shas = git(repoDir, ['rev-list', `origin/${drift.branch}..HEAD`]);
  const shaList = shas.out.split('\n').filter(Boolean);
  appendAudit(auditPath, {
    action: 'refused',
    reason: drift.state,
    shas: shaList,
    ahead: drift.ahead,
    behind: drift.behind,
  });
  await sendNotice(notifyFn, statePath, fromState, drift.state);
  return { action: 'refused', reason: drift.state, shas: shaList };
}

// Publish gate for the code bundle step. Its default is 'dry-run', which intentionally differs from the
// sync gate above (AGENT_MANAGER_LIVE_SYNC, default 'off'): unless set to 'on' this step only records what it would do.
function publishMode(env) {
  const v = String(env && env.AGENT_MANAGER_LIVE_CHECKOUT_SYNC || 'dry-run').toLowerCase();
  return v === 'on' ? 'on' : 'dry-run';
}

const PUBLISH_FAILED_KEY = 'code-publish:failed';

function publishDir(pipelineDir, env) {
  return env.AGENT_MANAGER_CODE_PUBLISH_DIR || path.join(pipelineDir, 'code-publish');
}

function holdPath(env) {
  return env.AGENT_MANAGER_CODE_PUBLISH_HOLD || path.join(env.HOME || os.homedir(), 'handoff', 'am-watch', 'HOLD-PUBLISH');
}

function gapMs(env) {
  const raw = String(env.AGENT_MANAGER_CODE_PUBLISH_GAP_MIN || '').trim();
  const n = Number(raw);
  return (raw && Number.isFinite(n) && n >= 0 ? n : DEFAULT_PUBLISH_GAP_MIN) * 60000;
}

// Why a sha that differs from the published one is not published now: 'held', 'deferred' or null.
function publishBlock(outDir, published, headSha, env, now) {
  if (!headSha || (published && published.sha === headSha)) return null;
  if (fs.existsSync(holdPath(env))) return 'held';
  if (!published) return null;
  let last;
  try { last = fs.statSync(path.join(outDir, 'latest.json')).mtimeMs; } catch (_) { return null; }
  return now - last < gapMs(env) ? 'deferred' : null;
}

// A failed publish (fetch error, throw or timeout from publishCode) leaves a marker so the next sweep retries it even when origin/master
// has not moved. The marker holds only the stuck sha and an attempt counter; the attempt is audited on the publish-error line.
function markPublishPending(statePath, auditPath, sha, error) {
  const prior = readStateObject(statePath).publishPending;
  const attempt = (prior && Number(prior.attempt)) || 0;
  const next = attempt + 1;
  writeStateFields(statePath, { publishPending: { attempt: next }, publishStuckSha: sha });
  appendAudit(auditPath, { action: 'publish-error', mode: 'on', sha, attempt: next, error });
  return next;
}

// Runs after the branch_merged sync. Fetches origin, then either records a dry-run line or publishes the code bundle.
// Never throws; a failure is audited, notified once until the next success, and the drain continues.
async function publishAfterFetch(repoDir, pipelineDir, options) {
  const env = options.env || process.env;
  const git = options.git || defaultGit;
  const notifyFn = options.notify || notify;
  const auditPath = path.join(pipelineDir, AUDIT_FILE);
  const statePath = path.join(pipelineDir, STATE_FILE);

  const fetched = git(repoDir, ['fetch', '--quiet', 'origin'], PUBLISH_GIT_TIMEOUT_MS);
  if (fetched.code !== 0) {
    const error = fetched.err || 'git fetch origin failed';
    appendAudit(auditPath, { action: 'fetch-error', error });
    if (publishMode(env) === 'on') {
      // The stuck sha is the local origin/master, the sha the next publish would bring.
      const head = git(repoDir, ['rev-parse', 'origin/master'], PUBLISH_GIT_TIMEOUT_MS);
      markPublishPending(statePath, auditPath, head.code === 0 ? head.out.trim() : '', error);
    }
    return { action: 'fetch-error' };
  }

  if (publishMode(env) === 'dry-run') {
    const head = git(repoDir, ['rev-parse', 'origin/master'], PUBLISH_GIT_TIMEOUT_MS);
    const sha8 = head.code === 0 ? head.out.trim().slice(0, 8) : 'unknown';
    appendAudit(auditPath, { action: 'publish', mode: 'dry-run', message: `would publish ${sha8} of origin/master` });
    return { action: 'publish', mode: 'dry-run', sha8 };
  }

  const outDir = publishDir(pipelineDir, env);
  const headRef = git(repoDir, ['rev-parse', 'origin/master'], PUBLISH_GIT_TIMEOUT_MS);
  const headSha = headRef.code === 0 ? headRef.out.trim() : '';
  const published = readPublished(outDir, PUBLISHED_REPO);
  const blocked = publishBlock(outDir, published, headSha, env, options.now || Date.now());
  if (blocked) {
    const sha8 = headSha.slice(0, 8);
    // One audit line per sha and reason, one notice per hold: a later run in the same state writes nothing.
    const state = readStateObject(statePath);
    if (state.codePublishBlocked !== `${blocked}:${sha8}`) {
      appendAudit(auditPath, { action: `publish-${blocked}`, mode: 'on', message: `${blocked} ${sha8} of origin/master` });
      writeStateFields(statePath, { codePublishBlocked: `${blocked}:${sha8}` });
    }
    if (blocked === 'held' && !state.codePublishHeld) {
      try {
        await notifyFn({ level: 'summary', key: 'code-publish:held', title: 'code publish held', text: `Master ${sha8} is not published to the nodes while ${holdPath(env)} exists.` });
      } catch (_) { /* a notify failure must not stop the run */ }
      writeStateFields(statePath, { codePublishHeld: true });
    }
    return { action: `publish-${blocked}`, mode: 'on', sha8, published: false };
  }

  let res = null;
  let failure = null;
  try {
    res = (options.publishCode || publishCode)({ repoDir, pipelineDir, outDir, timeoutMs: PUBLISH_GIT_TIMEOUT_MS });
  } catch (err) {
    failure = (err && err.message) || String(err);
  }

  const state = readStateObject(statePath);
  if (state.codePublishHeld || state.codePublishBlocked) writeStateFields(statePath, { codePublishHeld: false, codePublishBlocked: '' });

  if (failure === null) {
    const sha8 = String(res.sha || '').slice(0, 8);
    const done = res.reason === 'published';
    if (done) {
      appendAudit(auditPath, { action: 'publish', mode: 'on', message: `published ${sha8} ${done}`, reason: res.reason });
      appendAudit(auditPath, { action: 'published', mode: 'on', sha: res.sha });
    }
    // The pending marker clears only when the published sha is the origin/master sha seen at the start of this run.
    const caughtUp = Boolean(headSha) && res.sha === headSha;
    const clear = {};
    if (done && (state.publishPending || state.codePublishFailed)) {
      try {
        await notifyFn({ level: 'summary', key: 'live-checkout:recovered', title: 'code publish recovered', text: `Code bundle publish is current again at ${sha8}.` });
      } catch (_) {
        // a notify failure must not stop the drain
      }
    }
    if (state.codePublishFailed) clear.codePublishFailed = false;
    if (caughtUp && state.publishPending) { clear.publishPending = null; clear.publishStuckSha = ''; }
    if (Object.keys(clear).length) writeStateFields(statePath, clear);
    return { action: 'publish', mode: 'on', sha8, published: done };
  }

  const attempt = markPublishPending(statePath, auditPath, headSha, failure);
  if (attempt >= 2 && !state.codePublishFailed) {
    try {
      await notifyFn({
        level: 'summary',
        key: PUBLISH_FAILED_KEY,
        title: 'code publish failed',
        text: `Code bundle publish failed twice; the node is stuck on ${headSha || 'unknown'}: ${failure}`,
      });
    } catch (_) {
      // a notify failure must not stop the drain
    }
    writeStateFields(statePath, { codePublishFailed: true });
  }
  return { action: 'publish-error', error: failure };
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };

// The sweep's publish step. It runs only for the checkout this code runs from: the watchdog also sweeps other projects, whose master is not the node code.
async function publishFromSweep(repoDir, pipelineDir, options = {}) {
  const env = options.env || process.env;
  if (publishMode(env) !== 'on') return { action: 'skipped', reason: 'publish-not-on' };
  if (realOf(repoDir) !== realOf(options.codeRoot || path.resolve(__dirname, '..'))) return { action: 'skipped', reason: 'not-the-code-checkout' };
  return publishAfterFetch(repoDir, pipelineDir, options);
}

const queueEvents = require('./queue-events');
const CONSUMER = 'live-checkout-sync';

// branch_merged drain entry point. No timer: it runs only when the journal holds a branch_merged event.
async function onBranchMerged(repoDir, options = {}) {
  const env = options.env || process.env;
  if (mode(env) === 'off') {
    return { action: 'skipped', reason: 'mode-off' };
  }
  const pipelineDir = options.pipelineDir || repoDir;
  const fsImpl = options.fs || fs;
  const drained = queueEvents.drain(pipelineDir, CONSUMER, { fs: fsImpl });
  const merged = drained.events.some((e) => e && e.type === 'branch_merged');
  if (!merged) {
    drained.commit();
    return { action: 'idle' };
  }
  const result = await syncLiveCheckout(repoDir, options);
  const publish = await publishAfterFetch(repoDir, pipelineDir, options);
  drained.commit();
  return { ...result, publish };
}

module.exports = { syncLiveCheckout, onBranchMerged, publishFromSweep, mode, defaultGit, readLastState, writeLastState, appendAudit, sendNotice };

if (require.main === module) {
  const args = process.argv.slice(2);
  const repoDir = args[0];
  if (!repoDir) {
    process.stderr.write('usage: node src/live-checkout-sync.js <repo-dir> [--pipeline-dir DIR] [--mode on|dry-run]\n');
    process.exitCode = 2;
    process.exit();
  }
  let pipelineDir = repoDir;
  let envOverride = {};
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--pipeline-dir' && args[i + 1]) pipelineDir = args[++i];
    if (args[i] === '--mode' && args[i + 1]) { envOverride.AGENT_MANAGER_LIVE_SYNC = args[++i]; }
  }
  const env = { ...process.env, ...envOverride };
  syncLiveCheckout(repoDir, { env, pipelineDir }).then(async (result) => {
    const publish = await publishAfterFetch(repoDir, pipelineDir, { env });
    // A publish this reconcile made is one no event announced.
    if (publish.published === true) queueEvents.recordCorrection(pipelineDir, 'live-checkout-sync', 1);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }).catch((err) => {
    process.stderr.write(`error: ${err.message}\n`);
    process.exitCode = 1;
  });
}
