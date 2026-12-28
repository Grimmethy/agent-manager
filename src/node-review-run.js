'use strict';

// Node review run (multi-node plan): a node reviews the draft it filed in queue/node-review/ (see src/node-outbox.js draftDestination) and sends the result with it.
//
//   node src/node-review-run.js <pipeline dir>
//
// Runs only when AGENT_MANAGER_NODE_REVIEWS is 'shadow' or 'on'; unset, empty or 'off' returns at once and reads nothing.
// It takes the OLDEST *.json in <pipeline>/queue/node-review/ (by mtime, then name) and reviews a COPY of it with src/review-task.js.
// The review's repo root is a snapshot of the record's baseSha: a `git clone --shared` of the node checkout (record.nodeRepoPath), checked out
// detached at that commit in a temporary folder. The node checkout itself is never switched, written or indexed. The review uses the primary's
// prompts, gates, executed verification and vote rule. The node never applies, requeues or blocks anything because of the verdict.
// When the review succeeds, nodeReview = {taskId, diffSha, claims, derivedFacts: {}} is saved on the ORIGINAL record (a temporary file, then a rename
// over it), and only then is the record moved to <pipeline>/queue/node-outbox/. When the review does not succeed, or the base cannot be snapshotted,
// the record stays byte-identical in queue/node-review/ and one line goes to stderr (the lane log).
// Exports runNodeReview(opts); opts: pipelineDir, env, review (copyPath, env -> result), log (text -> void), agentRepo.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SHA_RE = /^[0-9a-f]{7,64}$/i;
const REVIEW_TASK = path.join(__dirname, 'review-task.js');
const AGENT_REPO = path.join(__dirname, '..');

function nodeReviewsOn(env) {
  const sw = env.AGENT_MANAGER_NODE_REVIEWS;
  return sw === 'shadow' || sw === 'on';
}

// The oldest *.json in dir (by mtime, then name), or null when there is none.
function oldestRecordName(dir) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch (e) { return null; }
  const stamped = [];
  for (const name of names) {
    try { stamped.push({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }); } catch (e) { /* vanished: skip */ }
  }
  if (!stamped.length) return null;
  stamped.sort((a, b) => (a.mtime - b.mtime) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return stamped[0].name;
}

function gitOut(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

// The full sha of baseSha as a commit in repo, or null when it is not one.
function resolveCommit(repo, baseSha) {
  try { return gitOut(repo, ['rev-parse', '--verify', '--quiet', `${baseSha}^{commit}`]) || null; } catch (e) { return null; }
}

// Makes snapshot a clone of repo (sharing its objects; the source is only read) checked out detached at sha.
function extractBase(repo, sha, snapshot) {
  execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', repo, snapshot], { stdio: 'ignore' });
  execFileSync('git', ['-C', snapshot, 'checkout', '--quiet', '--detach', sha], { stdio: 'ignore' });
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// The review as a child process, exactly as the primary runs it: the record path as the only argument; one JSON line on stdout.
function defaultReview(copyPath, env) {
  const r = spawnSync(process.execPath, [REVIEW_TASK, copyPath], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  const text = String(r.stdout || '').trim();
  try { return JSON.parse(text); } catch (e) { return { succeeded: false, reason: `review printed no result (exit ${r.status})` }; }
}

async function runNodeReview({ pipelineDir, env = process.env, review = defaultReview, log = (m) => process.stderr.write(m), agentRepo = AGENT_REPO } = {}) {
  if (!nodeReviewsOn(env)) return { ran: false, reason: 'switch off' };
  if (!pipelineDir) throw new Error('runNodeReview needs pipelineDir');
  const reviewDir = path.join(pipelineDir, 'queue', 'node-review');
  const outboxDir = path.join(pipelineDir, 'queue', 'node-outbox');
  const name = oldestRecordName(reviewDir);
  if (!name) return { ran: false, reason: 'nothing waiting' };
  const file = path.join(reviewDir, name);
  const bytes = fs.readFileSync(file);
  let record = null;
  try { record = JSON.parse(bytes.toString('utf8')); } catch (e) { record = null; }
  if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !record.id) {
    log(`node review not run ${name}: not a record with a string id; it stays in node-review\n`);
    return { ran: true, done: false, name };
  }
  const stay = (why) => {
    log(`node review not done for ${record.id}: ${why}; ${name} stays in node-review\n`);
    return { ran: true, done: false, name, why };
  };
  if (typeof record.baseSha !== 'string' || !SHA_RE.test(record.baseSha)) return stay('no usable baseSha on the record');
  const repo = typeof record.nodeRepoPath === 'string' ? record.nodeRepoPath : '';
  if (!repo || !path.isAbsolute(repo) || !fs.existsSync(repo)) return stay('nodeRepoPath is missing or not a folder');
  const commit = resolveCommit(repo, record.baseSha);
  if (!commit) return stay(`baseSha ${record.baseSha} is not a commit in ${repo}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'node-review-'));
  try {
    const snapshot = path.join(tmp, 'snapshot');
    try { extractBase(repo, commit, snapshot); } catch (e) { return stay(`base snapshot failed: ${e.message}`); }
    const copyDir = path.join(tmp, 'record');
    fs.mkdirSync(copyDir);
    const copyPath = path.join(copyDir, name);
    fs.writeFileSync(copyPath, bytes);
    const result = await review(copyPath, { ...env, AGENT_MANAGER_REPO_ROOT: snapshot });
    if (!result || result.succeeded !== true) {
      return stay(`review did not succeed (${result && result.reason ? result.reason : 'no result'})`);
    }
    let reviewed = {};
    try { reviewed = JSON.parse(fs.readFileSync(copyPath, 'utf8')) || {}; } catch (e) { reviewed = {}; }
    let codeSha = null;
    try { codeSha = gitOut(agentRepo, ['rev-parse', 'HEAD']) || null; } catch (e) { codeSha = null; }
    const rawDiff = typeof record.rawDiff === 'string' ? record.rawDiff : '';
    const nodeReview = {
      taskId: record.id,
      diffSha: sha256Hex(rawDiff),
      claims: {
        verdict: result.verdict === 'approved' ? 'approved' : 'rejected',
        votes: Array.isArray(reviewed.localVotes) ? reviewed.localVotes : [],
        reasons: result.reasons || result.blockedReason || reviewed.blockedReason || null,
        model: result.model || reviewed.reviewModel || null,
        codeSha,
        baseSha: commit,
        verification: reviewed.executedVerification || null,
      },
      derivedFacts: {},
    };

    const tmpFile = path.join(reviewDir, `.${name}.tmp-${process.pid}`);
    try {
      fs.writeFileSync(tmpFile, JSON.stringify({ ...record, nodeReview }, null, 2));
      fs.renameSync(tmpFile, file);
    } catch (e) {
      try { fs.unlinkSync(tmpFile); } catch (_) { /* nothing to clean */ }
      return stay(`saving nodeReview failed: ${e.message}`);
    }
    try {
      fs.mkdirSync(outboxDir, { recursive: true });
      fs.renameSync(file, path.join(outboxDir, name));
    } catch (e) {
      return stay(`moving to node-outbox failed: ${e.message} (nodeReview is saved on the record)`);
    }
    log(`node review of ${record.id}: ${nodeReview.claims.verdict}; ${name} moved to node-outbox\n`);
    return { ran: true, done: true, name, verdict: nodeReview.claims.verdict };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const pipelineDir = process.argv[2] || '';
  if (!pipelineDir) {
    process.stderr.write('usage: node src/node-review-run.js <pipeline dir>\n');
    process.exitCode = 2;
  } else {
    runNodeReview({ pipelineDir }).catch((e) => {
      process.stderr.write(`node review run failed: ${e.message}\n`);
      process.exitCode = 1;
    });
  }
}

module.exports = { runNodeReview, nodeReviewsOn, oldestRecordName, resolveCommit, extractBase };
