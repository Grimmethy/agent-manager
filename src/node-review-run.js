'use strict';

// Node review run (multi-node plan): a node reviews the draft it filed in queue/node-review/ (see src/node-outbox.js draftDestination) and sends the result with it.
//
//   node src/node-review-run.js <pipeline dir>             a cloud lane: review the oldest waiting record this process can claim
//   node src/node-review-run.js <pipeline dir> --hand-on   any other lane: while no cloud lane that reviews is alive, move the waiting records on unreviewed
//
// Reviews only when AGENT_MANAGER_NODE_REVIEWS is 'shadow' or 'on'. With any other value (unset, empty, 'off') it moves the waiting records to queue/node-outbox/ unreviewed and calls no review.
// One try per record. It is claimed first (src/record-claim.js, instances/node-review-claims/; the claim of a dead process is taken over), then a COPY is reviewed
// with src/review-task.js, and the record moves to queue/node-outbox/: with nodeReview = {taskId, diffSha, claims, derivedFacts: {}} when the review succeeded,
// otherwise without one (one log line), so the primary reviews it as it does today. A record in node-outbox is never overwritten.
// The repo root of the review is a throwaway clone (baseSnapshot) in which origin/<default> IS the commit the diff was made on, whatever the node checkout has moved
// to. The verdict binds nothing here: the node never applies, requeues or blocks because of it, and the draft's model statistics are not marked.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { claimRecord, releaseRecord, pidAlive } = require('./record-claim.js');
const { diffBaseOf } = require('./first-build.js');
const { sharedInstancesDir } = require('./instances-dir.js');

const REVIEW_TASK = path.join(__dirname, 'review-task.js');
const AGENT_REPO = path.join(__dirname, '..');
// What an earlier review or draft left on the record. Cleared on the copy, so everything in the claims comes from this review. Without abCallId
// recordOutcome (src/model-stats-client.js) has no draft call to mark as approved or rejected.
const STALE_FIELDS = ['localVotes', 'voteErrors', 'localVerdict', 'executedVerification', 'blockedReason', 'blockedStage', 'reviewProvider', 'reviewCaveat', 'nodeReview', 'abCallId'];

function nodeReviewsOn(env) {
  const sw = env.AGENT_MANAGER_NODE_REVIEWS;
  return sw === 'shadow' || sw === 'on';
}

// The *.json names in dir, oldest first (by mtime, then name).
function waitingNames(dir) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')); } catch (e) { return []; }
  const stamped = [];
  for (const name of names) {
    try { stamped.push({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }); } catch (e) { /* vanished: skip */ }
  }
  return stamped.sort((a, b) => (a.mtime - b.mtime) || (a.name < b.name ? -1 : 1)).map((s) => s.name);
}

function gitOut(repo, args, input) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'] }).trim();
}

// The full sha of ref as a commit in repo, or null when it is not one.
function resolveCommit(repo, ref) {
  try { return gitOut(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) || null; } catch (e) { return null; }
}

// Links the installed dependencies of the node checkout into the snapshot. The review reads them from its repo root and gives its own worktree a private copy
// (src/lib/draft-sandbox.js), exactly as on the primary, so nothing is written through a link.
function linkDependencies(repo, snapshot) {
  const packages = gitOut(snapshot, ['ls-files', '--', 'package.json', '*/package.json']).split('\n').filter(Boolean).map((p) => path.dirname(p));
  for (const rel of ['.venv', 'node_modules', ...packages.map((d) => path.join(d, 'node_modules'))]) {
    const target = path.join(repo, rel);
    const link = path.join(snapshot, rel);
    if (fs.existsSync(target) && !fs.existsSync(link)) fs.symlinkSync(fs.realpathSync(target), link);
  }
}

// Makes snapshot a clone of repo (sharing its objects; repo is only read), checked out detached at base. Its only branches are the default branch and, for a stacked
// draft, the hub branch, both at base, and its origin is itself: a fetch inside the review cannot reach the node checkout or move them. Throws with the reason.
function baseSnapshot(repo, base, snapshot, hubBranch) {
  const branches = [require('./git-runner.js').detectDefaultBranch(repo)];
  if (hubBranch) {
    const tip = resolveCommit(repo, `refs/remotes/origin/${hubBranch}`);
    if (!tip) throw new Error(`the hub branch ${hubBranch} is not in the node checkout`);
    if (tip !== base) throw new Error(`the hub branch ${hubBranch} has moved since the draft`);
    branches.push(hubBranch);
  }
  execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', repo, snapshot], { stdio: 'ignore' });
  gitOut(snapshot, ['checkout', '--quiet', '--detach', base]);
  const old = gitOut(snapshot, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']).split('\n').filter(Boolean);
  gitOut(snapshot, ['update-ref', '--no-deref', '--stdin'], old.map((ref) => `delete ${ref}\n`).join(''));
  for (const b of branches) for (const ref of [`refs/heads/${b}`, `refs/remotes/origin/${b}`]) gitOut(snapshot, ['update-ref', ref, base]);
  gitOut(snapshot, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branches[0]}`]);
  gitOut(snapshot, ['remote', 'set-url', 'origin', snapshot]);
  linkDependencies(repo, snapshot);
}

// How long one review may take: its executed verification budget (AGENT_MANAGER_REVIEW_VERIFY_BUDGET_MS, else EXECUTED_VERIFY_BUDGET_MS) plus the model silence limit
// (src/client-silence.js) for each vote it can ask for: three, and one more after a dropped claim (src/review-vote-decision.js).
function reviewLimitMs(env) {
  const budget = parseInt(env.AGENT_MANAGER_REVIEW_VERIFY_BUDGET_MS, 10);
  return (budget > 0 ? budget : require('./review-executed-verification.js').EXECUTED_VERIFY_BUDGET_MS) + 4 * require('./client-silence.js').resolveSilenceMs(env);
}

// The review as a child process, as the primary runs it: the record path as the only argument, one JSON line on stdout, stderr to the lane log. It leads its own
// process group (as in src/run-cmd.js), and at the time limit the whole group is ended.
function defaultReview(copyPath, env, { script = REVIEW_TASK, limitMs = reviewLimitMs(env), spawnFn = spawn, killFn = process.kill } = {}) {
  return new Promise((resolve) => {
    const child = spawnFn(process.execPath, [script, copyPath], { env, detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let text = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid > 1) { try { killFn(-child.pid, 'SIGKILL'); } catch (e) { /* already gone */ } }
    }, limitMs);
    const done = (result) => { clearTimeout(timer); resolve(result); };
    child.stdout.on('data', (d) => { text += d; });
    child.on('error', (e) => done({ succeeded: false, reason: `review did not start: ${e.message}` }));
    child.on('close', (code) => {
      if (timedOut) return done({ succeeded: false, reason: `review ended at its time limit of ${Math.round(limitMs / 1000)} s` });
      try { return done(JSON.parse(text)); } catch (e) { return done({ succeeded: false, reason: `review printed no result (exit ${code})` }); }
    });
  });
}

// Reviews a copy of the record. -> nodeReview; throws with the reason when there is no result.
async function reviewRecord(record, { pipelineDir, env, review, agentRepo }) {
  const baseSha = diffBaseOf(record);
  if (!baseSha) throw new Error('the record does not say which commit its diff was made on');
  const repo = typeof record.nodeRepoPath === 'string' ? record.nodeRepoPath : '';
  if (!path.isAbsolute(repo) || !fs.existsSync(repo)) throw new Error('nodeRepoPath is missing or not a folder');
  const base = resolveCommit(repo, baseSha);
  if (!base) throw new Error(`the base ${baseSha} is not a commit in ${repo}`);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-review-')));
  try {
    const snapshot = path.join(tmp, 'snapshot');
    baseSnapshot(repo, base, snapshot, record.stacked && record.stacked.branch);
    const copy = { ...record };
    for (const key of STALE_FIELDS) delete copy[key];
    const copyPath = path.join(tmp, `${path.basename(record.id)}.json`);
    fs.writeFileSync(copyPath, JSON.stringify(copy, null, 2));
    const result = await review(copyPath, { ...env, AGENT_MANAGER_PIPELINE_DIR: pipelineDir, AGENT_MANAGER_REPO_ROOT: snapshot, AGENT_MANAGER_APPLY_REPO_ROOT: snapshot, TMPDIR: tmp });
    if (!result || result.succeeded !== true) throw new Error((result && result.reason) || 'the review gave no result');
    if (!['approved', 'needs-work', 'blocked'].includes(result.verdict)) throw new Error(`the review gave no known verdict (${result.verdict})`);
    const reviewed = JSON.parse(fs.readFileSync(copyPath, 'utf8'));
    const votes = Array.isArray(reviewed.localVotes) ? reviewed.localVotes : [];
    return {
      taskId: record.id,
      diffSha: crypto.createHash('sha256').update(record.rawDiff).digest('hex'),
      claims: {
        verdict: result.verdict === 'approved' ? 'approved' : 'rejected',
        votes,
        reasons: result.reasons || result.blockedReason || reviewed.blockedReason || null,
        model: [...new Set(votes.map((v) => v && v.model).filter(Boolean))].join(', ') || null,   // null: decided without a vote
        codeSha: resolveCommit(agentRepo, 'HEAD'),
        baseSha: base,
        verification: reviewed.executedVerification || null,
      },
      derivedFacts: {},
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Moves one claimed record to node-outbox, reviewed when reviewFn is given. -> { name, moved, verdict?, why? }
async function settle(name, { reviewDir, outboxDir, log, reviewFn, idleWhy = 'no cloud lane that reviews is running' }) {
  const file = path.join(reviewDir, name);
  const stays = (why) => { log(`node review: ${file} stays in node-review: ${why}\n`); return { name, moved: false, why }; };
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (e) { return { name, moved: false, why: 'gone' }; }   // another lane finished it before this claim
  if (fs.existsSync(path.join(outboxDir, name))) return stays('node-outbox already holds a record of that name');
  let record = null;
  try { record = JSON.parse(bytes.toString('utf8')); } catch (e) { /* moved on as it is; the sender reports it */ }
  const isRecord = Boolean(record) && typeof record === 'object' && typeof record.id === 'string' && record.id !== '';
  const taskLabel = isRecord ? record.id : '(no task id)';
  let nodeReview;
  let why = idleWhy;
  if (reviewFn) {
    try { if (!isRecord) throw new Error('not a record with a string id'); nodeReview = await reviewFn(record); } catch (e) { why = e.message; }
  }
  try {
    if (!fs.readFileSync(file).equals(bytes)) return stays('it changed during the review');
    if (nodeReview || (isRecord && record.nodeReview !== undefined)) {
      const tmpFile = path.join(reviewDir, `.${name}.tmp-${process.pid}`);
      fs.writeFileSync(tmpFile, JSON.stringify({ ...record, nodeReview }, null, 2));   // an undefined nodeReview (one this node did not make) is left out
      fs.renameSync(tmpFile, file);
    }
    fs.mkdirSync(outboxDir, { recursive: true });
    require('./queue-owner.js').placeNoClobber(file, path.join(outboxDir, name));
  } catch (e) {
    return stays(e.message);
  }
  if (!nodeReview) { log(`node review: ${name} (task ${taskLabel}) moved to node-outbox without a node review: ${why}\n`); return { name, moved: true, why }; }
  log(`node review: ${name} moved to node-outbox: ${nodeReview.claims.verdict}\n`);
  return { name, moved: true, verdict: nodeReview.claims.verdict };
}

// True while a cloud lane that may review is running and not switched off or paused. By its daemon's pid, not by the age of its heartbeat: a lane in the middle of a
// long draft or review writes none.
function cloudReviewerAlive(pipelineDir, env) {
  return require('./lanes.js').getLanes(env).some((l) => {
    if (!l.cloud || l.reviews === false) return false;
    try {
      const hb = JSON.parse(fs.readFileSync(path.join(sharedInstancesDir(pipelineDir), `${l.id}.json`), 'utf8'));
      return ['starting', 'idle', 'queued', 'working'].includes(hb.status) && pidAlive(hb.daemonPid || hb.pid);
    } catch (e) { return false; }
  });
}

// Takes the waiting records oldest first, skipping those another live process holds, until one review has run (handOn: all of them, unreviewed).
async function runNodeReview({ pipelineDir, env = process.env, review = defaultReview, log = (m) => process.stderr.write(m), agentRepo = AGENT_REPO, handOn = false, reviewerAlive = cloudReviewerAlive } = {}) {
  const on = nodeReviewsOn(env);
  if (!pipelineDir) throw new Error('runNodeReview needs pipelineDir');
  const reviewDir = path.join(pipelineDir, 'queue', 'node-review');
  const outboxDir = path.join(pipelineDir, 'queue', 'node-outbox');
  const names = waitingNames(reviewDir);
  if (!names.length) return { ran: false, reason: 'nothing waiting' };
  if (on && handOn && reviewerAlive(pipelineDir, env)) return { ran: false, reason: 'a cloud lane reviews' };
  const claim = { claimsDir: path.join(sharedInstancesDir(pipelineDir), 'node-review-claims'), instanceId: env.AGENT_MANAGER_INSTANCE_ID || 'node' };
  let reviewRan = false;
  const once = (...args) => { reviewRan = true; return review(...args); };
  const reviewFn = on && !handOn ? (record) => reviewRecord(record, { pipelineDir, env, review: once, agentRepo }) : null;
  const idleWhy = on ? undefined : 'the node review switch is off';
  const settled = [];
  for (const name of names) {
    if (claimRecord(name, claim).status !== 'claimed') continue;
    try { settled.push(await settle(name, { reviewDir, outboxDir, log, reviewFn, idleWhy })); } finally { releaseRecord(name, claim); }
    if (reviewRan) break;
  }
  return { ran: true, settled };
}

if (require.main === module) {
  const pipelineDir = process.argv[2] || '';
  if (!pipelineDir) {
    process.stderr.write('usage: node src/node-review-run.js <pipeline dir> [--hand-on]\n');
    process.exitCode = 2;
  } else {
    runNodeReview({ pipelineDir, handOn: process.argv[3] === '--hand-on' }).catch((e) => {
      process.stderr.write(`node review run failed: ${e.message}\n`);
      process.exitCode = 1;
    });
  }
}

module.exports = { runNodeReview, defaultReview, reviewLimitMs, baseSnapshot, resolveCommit, cloudReviewerAlive };
